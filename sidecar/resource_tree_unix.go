//go:build unix

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

// Walk from directory descriptors so a concurrent replacement by a symlink
// cannot cause the filename search or directory browser to escape the project.
func openResourceTreeDirectory(root string, parts []string) (*os.File, error) {
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC
	fd, err := unix.Open(root, flags, 0)
	if err != nil {
		return nil, err
	}
	for _, part := range parts {
		next, openErr := unix.Openat(fd, part, flags|unix.O_NOFOLLOW, 0)
		_ = unix.Close(fd)
		if openErr != nil {
			if errors.Is(openErr, unix.ELOOP) || errors.Is(openErr, unix.ENOTDIR) {
				return nil, errResourceTreePath
			}
			return nil, openErr
		}
		fd = next
	}
	return os.NewFile(uintptr(fd), filepath.Join(root, filepath.Join(parts...))), nil
}

func resourceTreeIdentity(_ *os.File, info os.FileInfo) string {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%x.%x", stat.Dev, stat.Ino)
	}
	return ""
}
