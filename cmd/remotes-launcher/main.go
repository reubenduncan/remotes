package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type version [3]uint32

func parseVersion(tag string) (version, error) {
	var result version
	parts := strings.Split(strings.TrimPrefix(tag, "v"), ".")
	if !strings.HasPrefix(tag, "v") || len(parts) != len(result) {
		return result, fmt.Errorf("invalid stable release tag %q", tag)
	}
	for index, part := range parts {
		number, err := strconv.ParseUint(part, 10, 32)
		if err != nil || strconv.FormatUint(number, 10) != part {
			return result, fmt.Errorf("invalid stable release tag %q", tag)
		}
		result[index] = uint32(number)
	}
	return result, nil
}

func (v version) newerThan(other version) bool {
	for index, number := range v {
		if number != other[index] {
			return number > other[index]
		}
	}
	return false
}

func targetSuffix() string {
	system := runtime.GOOS
	if system == "darwin" {
		system = "macos"
	}
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	return system + "-" + arch
}

func executableName(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

func versionDirectory(root, tag string) string {
	return filepath.Join(root, tag+"-"+targetSuffix())
}

type installState struct {
	Current  string `json:"current"`
	Previous string `json:"previous,omitempty"`
}

func readState(root string) (installState, error) {
	var state installState
	data, err := os.ReadFile(filepath.Join(root, "current.json"))
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return state, err
	}
	if _, err := parseVersion(state.Current); err != nil {
		return state, err
	}
	if state.Previous != "" {
		_, err = parseVersion(state.Previous)
	}
	return state, err
}

func writeState(root string, state installState) error {
	temp, err := os.CreateTemp(root, ".current-")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	if err := json.NewEncoder(temp).Encode(state); err != nil {
		return err
	}
	if err := temp.Sync(); err != nil {
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return os.Rename(temp.Name(), filepath.Join(root, "current.json"))
}

func withInstallLock(root string, action func() error) error {
	lock := filepath.Join(root, ".install-lock")
	if err := os.Mkdir(lock, 0700); err != nil {
		if errors.Is(err, os.ErrExist) {
			return errors.New("another Remotes installation is in progress")
		}
		return err
	}
	defer os.Remove(lock)
	return action()
}

func bundleCommand(directory string, args ...string) (string, []string) {
	node := filepath.Join(directory, "bin", executableName("node"))
	cli := filepath.Join(directory, "src", "cli.mjs")
	return node, append([]string{cli}, args...)
}

func checkBundle(directory, tag string) error {
	info, err := os.Lstat(directory)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("installation target must be a regular directory")
	}
	data, err := os.ReadFile(filepath.Join(directory, "package.json"))
	if err != nil {
		return err
	}
	var manifest struct {
		Name    string
		Version string
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return err
	}
	if manifest.Name != "remotes" || "v"+manifest.Version != tag {
		return errors.New("archive version does not match the release")
	}
	node, args := bundleCommand(directory, "--self-test")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if output, err := exec.CommandContext(ctx, node, args...).CombinedOutput(); err != nil {
		return fmt.Errorf("startup check failed: %v %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

// The shell installer holds the installation lock while bootstrapping a version.
func activateInstalled(root, tag, manifestPath, signaturePath, bundle string) error {
	candidate, err := parseVersion(tag)
	if err != nil {
		return err
	}
	state, err := readState(root)
	if err == nil {
		active, _ := parseVersion(state.Current)
		if !candidate.newerThan(active) {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	key, err := verificationKey()
	if err != nil {
		return err
	}
	manifest, err := os.ReadFile(manifestPath)
	if err != nil {
		return err
	}
	signature, err := os.ReadFile(signaturePath)
	if err != nil {
		return err
	}
	digest, err := manifestDigest(manifest, signature, archiveName(tag), key)
	if err != nil {
		return err
	}
	target := versionDirectory(root, tag)
	if _, err := os.Lstat(target); err == nil {
		bundle = target
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := checkInstalled(bundle, tag, digest); err != nil {
		return err
	}
	if bundle != target {
		if err := os.Rename(bundle, target); err != nil {
			return err
		}
	}
	return writeState(root, installState{Current: tag, Previous: state.Current})
}

func rollback(root string) error {
	return withInstallLock(root, func() error {
		state, err := readState(root)
		if err != nil {
			return err
		}
		if state.Previous == "" {
			return errors.New("no previous managed version is installed")
		}
		if err := checkBundle(versionDirectory(root, state.Previous), state.Previous); err != nil {
			return err
		}
		if err := writeState(root, installState{Current: state.Previous, Previous: state.Current}); err != nil {
			return err
		}
		fmt.Println("Remotes will start " + state.Previous + " on the next launch.")
		return nil
	})
}

func run(launcher string, args []string) error {
	root := filepath.Dir(filepath.Dir(launcher))
	switch {
	case len(args) == 5 && args[0] == "--activate-installed":
		return activateInstalled(root, args[1], args[2], args[3], args[4])
	case len(args) == 2 && args[0] == "--install-update":
		emit := json.NewEncoder(os.Stdout)
		return installUpdate(root, args[1], func(event updateEvent) { _ = emit.Encode(event) })
	case len(args) == 1 && args[0] == "--rollback":
		return rollback(root)
	}
	state, err := readState(root)
	if err != nil {
		return fmt.Errorf("could not read the Remotes installation: %w", err)
	}
	node, command := bundleCommand(versionDirectory(root, state.Current), args...)
	if err := os.Setenv("REMOTES_MANAGED_LAUNCHER", launcher); err != nil {
		return err
	}
	return launch(node, command, os.Environ())
}

func main() {
	launcher, err := os.Executable()
	if err == nil {
		err = run(launcher, os.Args[1:])
	}
	if err != nil {
		var child *exec.ExitError
		if errors.As(err, &child) && child.ExitCode() > 0 {
			os.Exit(child.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "remotes:", err)
		os.Exit(1)
	}
}
