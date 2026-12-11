package main

import (
	"errors"
	"os"
	"strconv"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockFile(file *os.File, wait bool) error {
	const exclusive = 2
	const failImmediately = 1
	flags := uintptr(exclusive)
	if !wait {
		flags |= failImmediately
	}
	var position syscall.Overlapped
	ok, _, err := lockFileEx.Call(file.Fd(), flags, 0, 1, 0, uintptr(unsafe.Pointer(&position)))
	if ok != 0 {
		return nil
	}
	if !wait && errors.Is(err, syscall.Errno(33)) { // ERROR_LOCK_VIOLATION
		return errBusy
	}
	return err
}

func processIdentity(pid int) (string, error) {
	const queryLimitedInformation = 0x1000
	handle, err := syscall.OpenProcess(queryLimitedInformation, false, uint32(pid))
	if err != nil {
		if errors.Is(err, syscall.Errno(87)) || errors.Is(err, syscall.Errno(1168)) {
			return "", errGone
		}
		return "", err
	}
	defer syscall.CloseHandle(handle)
	var creation, exit, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return "", err
	}
	if exit.HighDateTime != 0 || exit.LowDateTime != 0 {
		return "", errGone
	}
	return strconv.FormatInt(creation.Nanoseconds(), 10), nil
}
