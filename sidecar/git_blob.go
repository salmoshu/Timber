package main

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
)

// Binary resources can be larger than editable text, but a preview has a finite transfer budget.
const maxSnapshotRawBytes int64 = 256 << 20

// Resolve the exact blob and check its type and size before opening the data stream.
func snapshotBlob(ctx context.Context, dir, object string) (*gitBlob, error) {
	if strings.ContainsAny(object, "\r\n\x00") {
		return nil, errResourceTreePath
	}
	cmd := exec.CommandContext(ctx, "git", "cat-file", "--batch-check")
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(object + "\n")
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	fields := strings.Fields(string(out))
	if len(fields) != 3 || fields[1] != "blob" || !shaRe.MatchString(fields[0]) {
		return nil, errors.New("提交中没有该文件")
	}
	size, err := strconv.ParseInt(fields[2], 10, 64)
	if err != nil || size < 0 {
		return nil, errors.New("无效的文件大小")
	}
	stream, cancel := context.WithCancel(ctx)
	return &gitBlob{ctx: stream, cancel: cancel, dir: dir, oid: fields[0], size: size}, nil
}

// ServeContent seeks to the end and back to determine the length, even for a HEAD.
// Keep a logical offset so metadata and conditional requests never inflate the blob.
type gitBlob struct {
	// A multipart ServeContent writer can still be reading when the client disconnects.
	mu                     sync.Mutex
	closed                 bool
	cancel                 context.CancelFunc
	ctx                    context.Context
	dir, oid               string
	size, offset, streamed int64
	cmd                    *exec.Cmd
	pipe                   io.ReadCloser
}

func (b *gitBlob) Seek(offset int64, whence int) (int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return 0, io.ErrClosedPipe
	}
	switch whence {
	case io.SeekStart:
	case io.SeekCurrent:
		offset += b.offset
	case io.SeekEnd:
		offset += b.size
	default:
		return 0, errors.New("无效的文件偏移量")
	}
	if offset < 0 {
		return 0, errors.New("无效的文件偏移量")
	}
	b.offset = offset
	return offset, nil
}

func (b *gitBlob) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return 0, io.ErrClosedPipe
	}
	if b.offset >= b.size {
		return 0, io.EOF
	}
	if b.offset < b.streamed {
		b.resetLocked()
	}
	if b.cmd == nil {
		cmd := exec.CommandContext(b.ctx, "git", "cat-file", "blob", b.oid)
		cmd.Dir = b.dir
		pipe, err := cmd.StdoutPipe()
		if err != nil {
			return 0, err
		}
		if err := cmd.Start(); err != nil {
			pipe.Close()
			return 0, err
		}
		b.cmd, b.pipe = cmd, pipe
	}
	if gap := b.offset - b.streamed; gap > 0 {
		n, err := io.CopyN(io.Discard, b.pipe, gap)
		b.streamed += n
		if err != nil {
			return 0, err
		}
	}
	n, err := b.pipe.Read(p)
	b.streamed += int64(n)
	b.offset += int64(n)
	return n, err
}

func (b *gitBlob) close() {
	if b.cancel != nil {
		b.cancel() // Unblock a pipe read before waiting for the reader's lock.
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	b.resetLocked()
}

func (b *gitBlob) resetLocked() {
	if b.cmd == nil {
		return
	}
	_ = b.pipe.Close()
	if b.streamed < b.size {
		_ = b.cmd.Process.Kill()
	}
	_ = b.cmd.Wait()
	b.cmd, b.pipe, b.streamed = nil, nil, 0
}
