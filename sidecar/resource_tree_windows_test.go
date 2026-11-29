package main

import (
	"encoding/binary"
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

func TestResourceTreeRejectsWindowsJunctions(t *testing.T) {
	// A junction exercises Windows reparse-point containment without needing
	// Developer Mode or symlink privileges on the test machine.
	testResourceTreeRejectsLinkedDirectories(t, func(target, path string) error {
		if err := os.Mkdir(path, 0o755); err != nil {
			return err
		}
		pathUTF16, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return err
		}
		handle, err := windows.CreateFile(pathUTF16, windows.GENERIC_WRITE, 0, nil,
			windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
		if err != nil {
			return err
		}
		defer windows.CloseHandle(handle)

		substitute, err := windows.UTF16FromString("\\??\\" + target)
		if err != nil {
			return err
		}
		printName, err := windows.UTF16FromString(target)
		if err != nil {
			return err
		}
		data := make([]byte, 16+2*(len(substitute)+len(printName)))
		binary.LittleEndian.PutUint32(data, windows.IO_REPARSE_TAG_MOUNT_POINT)
		binary.LittleEndian.PutUint16(data[4:], uint16(len(data)-8))
		binary.LittleEndian.PutUint16(data[10:], uint16(2*(len(substitute)-1)))
		binary.LittleEndian.PutUint16(data[12:], uint16(2*len(substitute)))
		binary.LittleEndian.PutUint16(data[14:], uint16(2*(len(printName)-1)))
		for i, value := range append(substitute, printName...) {
			binary.LittleEndian.PutUint16(data[16+2*i:], value)
		}
		var returned uint32
		return windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT,
			&data[0], uint32(len(data)), nil, 0, &returned, nil)
	})
}
