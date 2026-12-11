package main

import (
	"os"
	"os/exec"
)

func launch(node string, args, env []string) error {
	cmd := exec.Command(node, args...)
	cmd.Env = env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}
