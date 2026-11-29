package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

func openResourceTreeDirectory(root string, parts []string) (*os.File, error) {
	directory, err := os.Open(root)
	if err != nil || len(parts) == 0 {
		return directory, err
	}
	defer directory.Close()
	rootHandle := windows.Handle(directory.Fd())
	handle := rootHandle
	defer func() {
		if handle != rootHandle {
			_ = windows.CloseHandle(handle)
		}
	}()
	for _, part := range parts {
		name, err := windows.NewNTUnicodeString(part)
		if err != nil {
			return nil, errResourceTreePath
		}
		attr := windows.OBJECT_ATTRIBUTES{
			Length: uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})), RootDirectory: handle,
			ObjectName: name, Attributes: windows.OBJ_CASE_INSENSITIVE,
		}
		var next windows.Handle
		var status windows.IO_STATUS_BLOCK
		err = windows.NtCreateFile(&next, windows.FILE_READ_ATTRIBUTES|windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE|windows.SYNCHRONIZE,
			&attr, &status, nil, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
			windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_DIRECTORY_FILE, 0, 0)
		if err != nil {
			switch err {
			case windows.STATUS_NO_SUCH_FILE, windows.STATUS_OBJECT_PATH_NOT_FOUND, windows.STATUS_OBJECT_NAME_NOT_FOUND:
				return nil, os.ErrNotExist
			case windows.STATUS_NOT_A_DIRECTORY, windows.STATUS_FILE_IS_A_DIRECTORY:
				return nil, errResourceTreePath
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
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return nil, errResourceTreePath
		}
	}
	// 8.3 aliases cannot bypass the directory exclusions. Paths returned by
	// ReadDir are the ordinary long form, even if the imported root is an alias.
	actual, err := resourceTreeHandlePath(handle)
	if err != nil {
		return nil, err
	}
	rootName, err := resourceTreeHandlePath(rootHandle)
	if err != nil {
		return nil, err
	}
	want := strings.TrimRight(rootName, `\`) + `\` + strings.Join(parts, `\`)
	if !strings.EqualFold(actual, want) {
		return nil, errResourceTreePath
	}
	file := os.NewFile(uintptr(handle), filepath.Join(root, filepath.Join(parts...)))
	handle = rootHandle
	return file, nil
}

func resourceTreeHandlePath(handle windows.Handle) (string, error) {
	buf := make([]uint16, 512)
	for {
		n, err := windows.GetFinalPathNameByHandle(handle, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if n < uint32(len(buf)) {
			return windows.UTF16ToString(buf[:n]), nil
		}
		if n > 32768 {
			return "", errResourceTreePath
		}
		buf = make([]uint16, n+1)
	}
}

func resourceTreeIdentity(f *os.File, _ os.FileInfo) string {
	if f == nil {
		return ""
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info); err != nil {
		return ""
	}
	return fmt.Sprintf("%x.%x.%x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow)
}
