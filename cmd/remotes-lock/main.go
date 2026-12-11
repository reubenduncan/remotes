package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
)

var (
	errBusy = errors.New("a transfer or remote settings change is in progress")
	errGone = errors.New("process not running")
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func fail(err error) int {
	fmt.Fprintln(os.Stderr, err)
	return 1
}

func run(args []string) int {
	if len(args) == 2 && args[0] == "identity" {
		pid, err := strconv.Atoi(args[1])
		if err != nil || pid <= 0 {
			return fail(errors.New("invalid PID"))
		}
		identity, err := processIdentity(pid)
		if errors.Is(err, errGone) {
			return 3
		}
		if err != nil {
			return fail(err)
		}
		fmt.Println(identity)
		return 0
	}

	if len(args) < 3 || (args[0] != "hold" && args[0] != "run") {
		return fail(errors.New("expected identity PID, hold LOCK wait|try, or run LOCK COMMAND [ARG ...]"))
	}
	hold := args[0] == "hold"
	if hold && (len(args) != 3 || (args[2] != "wait" && args[2] != "try")) {
		return fail(errors.New("expected hold LOCK wait|try"))
	}
	file, err := os.OpenFile(args[1], os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return fail(err)
	}
	defer file.Close()
	if err := lockFile(file, !hold || args[2] == "wait"); err != nil {
		if errors.Is(err, errBusy) {
			return 75
		}
		return fail(err)
	}

	if hold {
		if _, err := io.WriteString(os.Stdout, "locked\n"); err != nil {
			return fail(err)
		}
		if _, err := io.Copy(io.Discard, os.Stdin); err != nil {
			return fail(err)
		}
		return 0
	}
	cmd := exec.Command(args[2], args[3:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() > 0 {
			return exit.ExitCode()
		}
		return fail(err)
	}
	return 0
}
