package main

import (
	"errors"
	"os"
	"os/exec"
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsTerminalDrainsOutputAfterConsoleShutdown(t *testing.T) {
	console, err := newTerminalPTY()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = console.Close() })
	output := console.(*terminalConPTY).OutputPipe()
	closeTerminalOnExit(console)
	if output.Fd() == ^uintptr(0) {
		t.Fatal("console shutdown closed the output pipe before it could drain")
	}
	if err := console.Resize(80, 24); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("resize after console shutdown: %v", err)
	}
}

// Run with a fixed number of scheduler threads, isolated from the HTTP and Git
// workers, caches and other handle owners in the rest of the test process.
func TestWindowsTerminalHandleLifetime(t *testing.T) {
	const marker = "TIMBER_TEST_TERMINAL_HANDLES"
	if os.Getenv(marker) != "child" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(exe, "-test.run=^TestWindowsTerminalHandleLifetime$", "-test.timeout=2m")
		cmd.Env = append(os.Environ(), marker+"=child", "GOMAXPROCS=2")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("terminal process handle check failed: %v\n%s", err, out)
		}
		return
	}
	query := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetProcessHandleCount")
	sample := func() uint32 {
		t.Helper()
		runtime.GC()
		var handles uint32
		ok, _, err := query.Call(uintptr(windows.CurrentProcess()), uintptr(unsafe.Pointer(&handles)))
		if ok == 0 {
			t.Fatal(err)
		}
		return handles
	}
	run := func(n int) {
		t.Helper()
		for i := 0; i < n; i++ {
			if !t.Run("open-close", TestRemovingProjectReleasesLiveTerminalStream) {
				t.FailNow()
			}
		}
	}
	// Warm up the job scheduler and the HTTP connection pool. Look for
	// sustained per-session growth across both batches. A single burst in
	// runtime thread creation can add several handles even with no leak.
	run(10)
	before := sample()
	run(16)
	middle := sample()
	run(16)
	after := sample()
	if middle > before+8 && after > middle+8 {
		t.Fatalf("handles after 10, 26 and 42 sessions: %d, %d, %d", before, middle, after)
	}
}
