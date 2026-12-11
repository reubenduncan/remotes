package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const maxExtractedSize = 2 << 30

type extraction struct {
	root      string
	remaining int64
}

func (e *extraction) entry(name string, mode os.FileMode, size int64, data io.Reader) error {
	// Archives contain a single remotes/ tree with regular files and directories.
	name = strings.TrimSuffix(name, "/")
	if (name != "remotes" && !strings.HasPrefix(name, "remotes/")) ||
		path.Clean(name) != name || strings.ContainsAny(name, "\\:") {
		return fmt.Errorf("invalid path in release archive: %q", name)
	}
	relative := filepath.FromSlash(name)
	if !filepath.IsLocal(relative) {
		return fmt.Errorf("invalid path in release archive: %q", name)
	}
	for _, segment := range strings.Split(name, "/") {
		if strings.HasSuffix(segment, ".") || strings.HasSuffix(segment, " ") {
			return fmt.Errorf("invalid path in release archive: %q", name)
		}
	}
	target := filepath.Join(e.root, relative)
	if mode.IsDir() {
		return os.MkdirAll(target, 0755)
	}
	if !mode.IsRegular() || size < 0 || size > e.remaining {
		return errors.New("invalid file type or size in the release archive")
	}
	e.remaining -= size
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return err
	}
	file, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600|mode.Perm())
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err := io.CopyN(file, data, size); err != nil {
		return err
	}
	return file.Close()
}

func extractArchive(ctx context.Context, archive, root string) error {
	extract := extraction{root: root, remaining: maxExtractedSize}
	if strings.HasSuffix(archive, ".zip") {
		reader, err := zip.OpenReader(archive)
		if err != nil {
			return err
		}
		defer reader.Close()
		for _, entry := range reader.File {
			if err := ctx.Err(); err != nil {
				return err
			}
			stream, err := entry.Open()
			if err != nil {
				return err
			}
			err = extract.entry(entry.Name, entry.Mode(), int64(entry.UncompressedSize64), stream)
			stream.Close()
			if err != nil {
				return err
			}
		}
		return nil
	}

	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	stream, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer stream.Close()
	reader := tar.NewReader(stream)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := extract.entry(header.Name, header.FileInfo().Mode(), header.Size, reader); err != nil {
			return err
		}
	}
}
