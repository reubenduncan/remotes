package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func writeFile(t *testing.T, name string, contents []byte, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, contents, mode); err != nil {
		t.Fatal(err)
	}
}

func bundleFiles(tag, script string) map[string]string {
	return map[string]string{
		"remotes/package.json": fmt.Sprintf(`{"name":"remotes","version":%q}`, tag[1:]),
		"remotes/bin/node":     script,
		"remotes/src/cli.mjs":  "",
	}
}

func tarContents(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var data bytes.Buffer
	compressed := gzip.NewWriter(&data)
	writer := tar.NewWriter(compressed)
	for name, contents := range files {
		if err := writer.WriteHeader(&tar.Header{Name: name, Mode: 0700, Size: int64(len(contents))}); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func TestInstallRelease(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("test bundles use a shell script as their Node executable")
	}
	const current = "v1.9.0"
	const candidate = "v1.10.0"
	const healthy = "#!/bin/sh\n[ \"$2\" = --self-test ]\n"
	for _, test := range []struct {
		name, failure string
	}{
		{"valid release", ""},
		{"invalid signature", "signature could not be verified"},
		{"wrong archive digest", "checksum could not be verified"},
		{"traversal", "invalid path in release archive"},
		{"failed startup check", "startup check failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			for name, contents := range bundleFiles(current, healthy) {
				writeFile(t, filepath.Join(versionDirectory(root, current), strings.TrimPrefix(name, "remotes/")),
					[]byte(contents), 0700)
			}
			if err := writeState(root, installState{Current: current}); err != nil {
				t.Fatal(err)
			}
			files := bundleFiles(candidate, healthy)
			switch test.name {
			case "traversal":
				files["remotes/../escaped"] = "outside the bundle"
			case "failed startup check":
				files["remotes/bin/node"] = "#!/bin/sh\nexit 1\n"
			}
			archive := tarContents(t, files)
			name := archiveName(candidate)
			manifest := []byte(fmt.Sprintf("%x  %s\n", sha256.Sum256(archive), name))
			public, private, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			signature := ed25519.Sign(private, manifest)
			switch test.name {
			case "invalid signature":
				signature[0] ^= 1
			case "wrong archive digest":
				archive[0] ^= 1
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/SHA256SUMS":
					_, _ = w.Write(manifest)
				case "/SHA256SUMS.sig":
					_, _ = w.Write(signature)
				case "/" + name:
					_, _ = w.Write(archive)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			var progress int64
			install := func(tag string) error {
				return installRelease(context.Background(), root, tag, server.URL, server.Client(), public, func(event updateEvent) {
					if event.Phase == "downloading" {
						progress = event.Bytes
					}
				})
			}
			err = install(candidate)
			if test.failure != "" {
				if err == nil || !strings.Contains(err.Error(), test.failure) {
					t.Fatalf("expected %q, got %v", test.failure, err)
				}
				state, readErr := readState(root)
				if readErr != nil || state.Current != current {
					t.Fatalf("failed update changed the active version: %+v, %v", state, readErr)
				}
				if _, err := os.Stat(versionDirectory(root, candidate)); !os.IsNotExist(err) {
					t.Fatalf("failed update left an installation target: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			state, err := readState(root)
			if err != nil || state != (installState{Current: candidate, Previous: current}) {
				t.Fatalf("unexpected installation state: %+v, %v", state, err)
			}
			if progress != int64(len(archive)) {
				t.Fatalf("reported %d bytes, expected %d", progress, len(archive))
			}
			if err := install(current); err == nil {
				t.Fatal("an older release was accepted as an update")
			}
			if err := rollback(root); err != nil {
				t.Fatal(err)
			}
			state, err = readState(root)
			if err != nil || state != (installState{Current: current, Previous: candidate}) {
				t.Fatalf("unexpected rollback state: %+v, %v", state, err)
			}
			progress = 0
			if err := install(candidate); err != nil || progress != 0 {
				t.Fatalf("could not reactivate the verified local copy: %v", err)
			}
		})
	}
}

func TestExtractZip(t *testing.T) {
	for _, name := range []string{"remotes/bin/node.exe", "remotes/../escape"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			archive := filepath.Join(root, "release.zip")
			var data bytes.Buffer
			writer := zip.NewWriter(&data)
			entry, err := writer.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := entry.Write([]byte("executable")); err != nil {
				t.Fatal(err)
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			writeFile(t, archive, data.Bytes(), 0600)
			err = extractArchive(context.Background(), archive, root)
			if strings.Contains(name, "..") {
				if err == nil {
					t.Fatal("extracted a path outside the bundle")
				}
			} else if err != nil {
				t.Fatal(err)
			} else if content, err := os.ReadFile(filepath.Join(root, name)); err != nil || string(content) != "executable" {
				t.Fatalf("unexpected extracted content %q, %v", content, err)
			}
		})
	}
}
