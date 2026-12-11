package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const releaseURL = "https://github.com/reubenduncan/remotes/releases/download/"
const maxArchiveSize = 512 << 20

// The release build sets this to the hex-encoded public key.
var releasePublicKey string

type updateEvent struct {
	Phase string `json:"phase"`
	Bytes int64  `json:"bytes,omitempty"`
	Total int64  `json:"total,omitempty"`
}

func archiveName(tag string) string {
	extension := ".tar.gz"
	if runtime.GOOS == "windows" {
		extension = ".zip"
	}
	return "remotes-" + tag + "-" + targetSuffix() + extension
}

func verificationKey() (ed25519.PublicKey, error) {
	key, err := hex.DecodeString(releasePublicKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("the launcher has no release verification key")
	}
	return ed25519.PublicKey(key), nil
}

func installUpdate(root, tag string, emit func(updateEvent)) error {
	if _, err := parseVersion(tag); err != nil {
		return err
	}
	key, err := verificationKey()
	if err != nil {
		return err
	}
	client := &http.Client{
		Timeout: 15 * time.Minute,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if req.URL.Scheme != "https" || len(via) >= 10 {
				return errors.New("invalid release download redirect")
			}
			return nil
		},
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	return installRelease(ctx, root, tag, releaseURL+tag, client, key, emit)
}

func get(ctx context.Context, client *http.Client, url string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "remotes-launcher")
	response, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, fmt.Errorf("release download returned %s", response.Status)
	}
	return response, nil
}

func getSmallFile(ctx context.Context, client *http.Client, url string, limit int64) ([]byte, error) {
	response, err := get(ctx, client, url)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if int64(len(data)) > limit {
		return nil, errors.New("release metadata exceeds the expected size")
	}
	return data, err
}

func signedDigest(ctx context.Context, client *http.Client, base, name string, key ed25519.PublicKey) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	manifest, err := getSmallFile(ctx, client, base+"/SHA256SUMS", 64<<10)
	if err != nil {
		return nil, err
	}
	signature, err := getSmallFile(ctx, client, base+"/SHA256SUMS.sig", ed25519.SignatureSize)
	if err != nil {
		return nil, err
	}
	return manifestDigest(manifest, signature, name, key)
}

func manifestDigest(manifest, signature []byte, name string, key ed25519.PublicKey) ([]byte, error) {
	if !ed25519.Verify(key, manifest, signature) {
		return nil, errors.New("release manifest signature could not be verified")
	}
	var digest []byte
	for _, line := range strings.Split(string(manifest), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || fields[1] != name {
			continue
		}
		if digest != nil {
			return nil, errors.New("release manifest has duplicate checksums for this archive")
		}
		var err error
		digest, err = hex.DecodeString(fields[0])
		if err != nil || len(digest) != sha256.Size {
			return nil, errors.New("release manifest has an invalid archive checksum")
		}
	}
	if digest == nil {
		return nil, errors.New("release manifest has no archive for this platform")
	}
	return digest, nil
}

type downloadProgress struct {
	event updateEvent
	last  time.Time
	emit  func(updateEvent)
}

func (p *downloadProgress) Write(data []byte) (int, error) {
	p.event.Bytes += int64(len(data))
	if time.Since(p.last) >= 200*time.Millisecond || p.event.Bytes == p.event.Total {
		p.emit(p.event)
		p.last = time.Now()
	}
	return len(data), nil
}

func downloadArchive(ctx context.Context, client *http.Client, url, destination string, expected []byte, emit func(updateEvent)) error {
	response, err := get(ctx, client, url)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.ContentLength > maxArchiveSize {
		return errors.New("release archive exceeds the download size limit")
	}
	file, err := os.Create(destination)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	progress := downloadProgress{event: updateEvent{Phase: "downloading", Total: response.ContentLength}, emit: emit}
	emit(progress.event)
	written, err := io.Copy(io.MultiWriter(file, hash, &progress), io.LimitReader(response.Body, maxArchiveSize+1))
	if err != nil {
		return err
	}
	if written > maxArchiveSize {
		return errors.New("release archive exceeds the download size limit")
	}
	if !bytes.Equal(hash.Sum(nil), expected) {
		return errors.New("release archive checksum could not be verified")
	}
	return file.Close()
}

func installRelease(ctx context.Context, root, tag, base string, client *http.Client, key ed25519.PublicKey, emit func(updateEvent)) error {
	candidate, err := parseVersion(tag)
	if err != nil {
		return err
	}
	if _, err := activeForUpdate(root, candidate); err != nil {
		return err
	}
	emit(updateEvent{Phase: "verifying"})
	name := archiveName(tag)
	digest, err := signedDigest(ctx, client, base, name, key)
	if err != nil {
		return err
	}

	target := versionDirectory(root, tag)
	var staged string
	if _, err := os.Lstat(target); errors.Is(err, os.ErrNotExist) {
		work, err := os.MkdirTemp(root, ".update-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(work)
		staged, err = stageRelease(ctx, client, base+"/"+name, name, work, tag, digest, emit)
		if err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	return withInstallLock(root, func() error {
		state, err := activeForUpdate(root, candidate)
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := os.Lstat(target); errors.Is(err, os.ErrNotExist) && staged != "" {
			if err := os.Rename(staged, target); err != nil {
				return err
			}
		} else {
			emit(updateEvent{Phase: "checking"})
			if err := checkInstalled(target, tag, digest); err != nil {
				return err
			}
		}
		return writeState(root, installState{Current: tag, Previous: state.Current})
	})
}

func activeForUpdate(root string, candidate version) (installState, error) {
	state, err := readState(root)
	if err != nil {
		return state, err
	}
	active, _ := parseVersion(state.Current)
	if !candidate.newerThan(active) {
		return state, errors.New("this release is already installed or older than the active version")
	}
	return state, nil
}

func checkInstalled(target, tag string, digest []byte) error {
	info, err := os.Lstat(target)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("release target must be a regular directory")
	}
	receipt, err := os.ReadFile(filepath.Join(target, "archive.sha256"))
	if err != nil || strings.TrimSpace(string(receipt)) != hex.EncodeToString(digest) {
		return errors.New("a different copy of this version already exists in the installation")
	}
	return checkBundle(target, tag)
}

func stageRelease(ctx context.Context, client *http.Client, url, name, work, tag string, digest []byte,
	emit func(updateEvent)) (string, error) {
	archive := filepath.Join(work, name)
	if err := downloadArchive(ctx, client, url, archive, digest, emit); err != nil {
		return "", err
	}
	emit(updateEvent{Phase: "checking"})
	if err := extractArchive(ctx, archive, work); err != nil {
		return "", err
	}
	bundle := filepath.Join(work, "remotes")
	if err := checkBundle(bundle, tag); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(bundle, "archive.sha256"), []byte(hex.EncodeToString(digest)+"\n"), 0600); err != nil {
		return "", err
	}
	return bundle, nil
}
