//go:build linux || darwin

package main

import (
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
)

func lockFile(file *os.File, wait bool) error {
	flags := syscall.LOCK_EX
	if !wait {
		flags |= syscall.LOCK_NB
	}
	for {
		err := syscall.Flock(int(file.Fd()), flags)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if !wait && errors.Is(err, syscall.EWOULDBLOCK) {
			return errBusy
		}
		return err
	}
}

func processIdentity(pid int) (string, error) {
	cmd := exec.Command("/bin/ps", "-p", strconv.Itoa(pid), "-o", "lstart=", "-o", "stat=")
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 {
			return "", errGone
		}
		return "", err
	}
	fields := strings.Fields(string(out))
	if len(fields) == 0 || strings.HasPrefix(fields[len(fields)-1], "Z") {
		return "", errGone
	}
	return strings.Join(fields[:len(fields)-1], " "), nil
}
