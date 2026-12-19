package main

import (
	"errors"
	"os"
	"os/exec"
	"sync"
	"unsafe"

	"github.com/aymanbagabas/go-pty"
	"golang.org/x/sys/windows"
)

var updateConsoleAttribute = windows.NewLazySystemDLL("kernel32.dll").NewProc("UpdateProcThreadAttribute")

// Keep the output pipe alive after ClosePseudoConsole so the reader can drain
// the final frame even on Windows versions where that call returns immediately.
type terminalConPTY struct {
	pty.ConPty
	mu     sync.Mutex
	closed bool
}

func newTerminalPTY() (pty.Pty, error) {
	console, err := pty.New()
	if err != nil {
		return nil, err
	}
	return &terminalConPTY{ConPty: console.(pty.ConPty)}, nil
}

func closeTerminalOnExit(console pty.Pty) {
	console.(*terminalConPTY).closePseudoConsole()
}

func (c *terminalConPTY) closePseudoConsole() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed {
		windows.ClosePseudoConsole(windows.Handle(c.Fd()))
		c.closed = true
	}
}

func (c *terminalConPTY) Resize(cols, rows int) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return os.ErrClosed
	}
	return c.ConPty.Resize(cols, rows)
}

func (c *terminalConPTY) Close() error {
	// A cancelled stream has no reader. Close its side of the pipe to unblock
	// ClosePseudoConsole, including on older Windows where it can wait.
	outputErr := c.OutputPipe().Close()
	c.closePseudoConsole()
	return errors.Join(outputErr, c.InputPipe().Close())
}

// go-pty v0.2.2 keeps the original CreateProcess handle open after FindProcess.
// Use its ConPTY and pipes, but own both startup handles until Go takes over.
func startTerminalShell(console pty.Pty, cmd *pty.Cmd) (*os.Process, func() (*os.ProcessState, error), error) {
	app, err := windows.UTF16PtrFromString(cmd.Path)
	if err != nil {
		return nil, nil, err
	}
	line, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(cmd.Args))
	if err != nil {
		return nil, nil, err
	}
	dir, err := windows.UTF16PtrFromString(cmd.Dir)
	if err != nil {
		return nil, nil, err
	}
	// Environ handles duplicate Windows keys, including existing TERM values.
	var env []uint16
	for _, entry := range (&exec.Cmd{Env: cmd.Env}).Environ() {
		encoded, err := windows.UTF16FromString(entry)
		if err != nil {
			return nil, nil, err
		}
		env = append(env, encoded...)
	}
	env = append(env, 0)

	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return nil, nil, err
	}
	defer attrs.Delete()
	// This attribute takes the HPCON value itself, not a pointer to the handle.
	handle := console.Fd()
	ok, _, err := updateConsoleAttribute.Call(uintptr(unsafe.Pointer(attrs.List())), 0,
		windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, handle, unsafe.Sizeof(handle), 0, 0)
	if ok == 0 {
		return nil, nil, err
	}
	si := windows.StartupInfoEx{ProcThreadAttributeList: attrs.List()}
	si.Cb = uint32(unsafe.Sizeof(si))
	// Leave the three standard handles empty for ConPTY. Otherwise cmd.exe
	// can inherit the parent process pipes when the server itself is redirected.
	si.Flags = windows.STARTF_USESTDHANDLES
	var info windows.ProcessInformation
	const flags = windows.CREATE_UNICODE_ENVIRONMENT | windows.EXTENDED_STARTUPINFO_PRESENT
	if err := windows.CreateProcess(app, line, nil, nil, false, flags, &env[0], dir, &si.StartupInfo, &info); err != nil {
		return nil, nil, err
	}
	defer windows.CloseHandle(info.Thread)
	defer windows.CloseHandle(info.Process)
	process, err := os.FindProcess(int(info.ProcessId))
	if err != nil {
		_ = windows.TerminateProcess(info.Process, 1)
		return nil, nil, err
	}
	return process, process.Wait, nil
}
