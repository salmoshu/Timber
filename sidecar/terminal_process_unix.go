//go:build !windows

package main

import (
	"os"

	"github.com/aymanbagabas/go-pty"
)

func newTerminalPTY() (pty.Pty, error) { return pty.New() }

// The Unix reader reaches EOF once the shell closes the slave.
func closeTerminalOnExit(pty.Pty) {}

func startTerminalShell(console pty.Pty, cmd *pty.Cmd) (*os.Process, func() (*os.ProcessState, error), error) {
	if err := cmd.Start(); err != nil {
		return nil, nil, err
	}
	if unixConsole, ok := console.(pty.UnixPty); ok {
		// The output reader should reach EOF when the child releases its slave.
		_ = unixConsole.Slave().Close()
	}
	return cmd.Process, func() (*os.ProcessState, error) {
		err := cmd.Wait()
		return cmd.ProcessState, err
	}, nil
}
