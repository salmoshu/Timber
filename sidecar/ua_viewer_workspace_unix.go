//go:build unix

package main

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// Walk from a directory descriptor and do not follow links below that root.
// Opening by name after EvalSymlinks or Lstat would race a directory swap.
func uaOpenWorkspaceFile(root string, parts []string) (*os.File, error) {
	const dirFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC
	fd, err := unix.Open(root, dirFlags, 0)
	if err != nil {
		return nil, err
	}
	for i, part := range parts {
		flags := dirFlags
		if i == len(parts)-1 {
			// O_NONBLOCK prevents a FIFO from blocking the HTTP handler.
			flags = unix.O_RDONLY | unix.O_NONBLOCK | unix.O_CLOEXEC
		}
		next, err := unix.Openat(fd, part, flags|unix.O_NOFOLLOW, 0)
		_ = unix.Close(fd)
		if err != nil {
			if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
				return nil, errUAWorkspaceLink
			}
			return nil, err
		}
		fd = next
	}
	var stat unix.Stat_t
	if err := unix.Fstat(fd, &stat); err != nil {
		_ = unix.Close(fd)
		return nil, err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Nlink > 1 {
		_ = unix.Close(fd)
		return nil, errUAWorkspaceLink
	}
	return os.NewFile(uintptr(fd), filepath.Join(root, filepath.Join(parts...))), nil
}
