//go:build linux || darwin

package main

import "syscall"

func launch(node string, args, env []string) error {
	return syscall.Exec(node, append([]string{node}, args...), env)
}
