package main

import (
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Open one Windows path component relative to an already-open directory.
// FILE_OPEN_REPARSE_POINT keeps links/junctions from substituting another tree.
func uaOpenWorkspaceFile(root string, parts []string) (*os.File, error) {
	directory, err := os.Open(root)
	if err != nil {
		return nil, err
	}
	defer directory.Close()
	rootHandle := windows.Handle(directory.Fd())
	var rootInfo windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(rootHandle, &rootInfo); err != nil {
		return nil, err
	}
	if rootInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return nil, errUAWorkspaceLink
	}
	handle := rootHandle
	defer func() {
		if handle != rootHandle {
			_ = windows.CloseHandle(handle)
		}
	}()
	for i, part := range parts {
		name, err := windows.NewNTUnicodeString(part)
		if err != nil {
			return nil, errUAWorkspaceLink
		}
		last := i == len(parts)-1
		flags := uint32(windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT)
		access := uint32(windows.FILE_READ_ATTRIBUTES | windows.SYNCHRONIZE)
		if last {
			flags |= windows.FILE_NON_DIRECTORY_FILE
			access |= windows.FILE_READ_DATA
		} else {
			flags |= windows.FILE_DIRECTORY_FILE
			access |= windows.FILE_TRAVERSE
		}
		attr := windows.OBJECT_ATTRIBUTES{
			Length: uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})), RootDirectory: handle,
			ObjectName: name, Attributes: windows.OBJ_CASE_INSENSITIVE,
		}
		var next windows.Handle
		var status windows.IO_STATUS_BLOCK
		err = windows.NtCreateFile(&next, access, &attr, &status, nil, 0,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
			windows.FILE_OPEN, flags, 0, 0)
		if err != nil {
			switch err {
			case windows.STATUS_NO_SUCH_FILE, windows.STATUS_OBJECT_NAME_NOT_FOUND, windows.STATUS_OBJECT_PATH_NOT_FOUND:
				return nil, os.ErrNotExist
			case windows.STATUS_NOT_A_DIRECTORY, windows.STATUS_FILE_IS_A_DIRECTORY:
				return nil, errUAWorkspaceLink
			default:
				return nil, err
			}
		}
		if handle != rootHandle {
			_ = windows.CloseHandle(handle)
		}
		handle = next
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
			return nil, err
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || last && info.NumberOfLinks > 1 {
			return nil, errUAWorkspaceLink
		}
	}
	if err := uaCheckWindowsWorkspaceName(handle); err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(handle), filepath.Join(root, filepath.Join(parts...)))
	handle = rootHandle // file now owns the handle.
	return file, nil
}

// Windows can open the same file via an 8.3 name even when its long name is
// .git. Check the normalized path of the actual handle, never reopen by name.
func uaCheckWindowsWorkspaceName(handle windows.Handle) error {
	buf := make([]uint16, 512)
	for {
		n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return err
		}
		if n >= uint32(len(buf)) {
			if n > 32768 {
				return errUAWorkspaceLink
			}
			buf = make([]uint16, n+1)
			continue
		}
		name := filepath.ToSlash(windows.UTF16ToString(buf[:n]))
		for _, part := range strings.Split(name, "/") {
			if uaWorkspaceGitName(part) {
				return errUAWorkspaceLink
			}
		}
		return nil
	}
}
