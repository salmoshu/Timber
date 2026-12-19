package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// Folder and single-file workspaces may address the same file through different project IDs.
type documentWriteLocks struct {
	mu    sync.Mutex
	files map[string]*documentLock
}
type documentLock struct {
	mu    sync.Mutex
	users int
}

func (locks *documentWriteLocks) acquire(path string) func() {
	key := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(key); err == nil {
		key = resolved
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		key = strings.ToLower(key)
	}
	locks.mu.Lock()
	if locks.files == nil {
		locks.files = make(map[string]*documentLock)
	}
	lock := locks.files[key]
	if lock == nil {
		lock = new(documentLock)
		locks.files[key] = lock
	}
	lock.users++
	locks.mu.Unlock()
	lock.mu.Lock()
	return func() {
		lock.mu.Unlock()
		locks.mu.Lock()
		lock.users--
		if lock.users == 0 {
			delete(locks.files, key)
		}
		locks.mu.Unlock()
	}
}

var errDocumentConflict = errors.New("文件已在外部修改，未覆盖磁盘内容")

// Check the actual bytes after staging the replacement. An external process does not share our lock.
func verifyDocumentBase(path string, original os.FileInfo, expected string) error {
	f, err := os.Open(path)
	if err != nil {
		return errDocumentConflict
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !os.SameFile(original, info) || !info.Mode().IsRegular() || info.Size() > maxDocBytes ||
		info.Size() != original.Size() || !info.ModTime().Equal(original.ModTime()) {
		return errDocumentConflict
	}
	if expected == "" {
		return nil
	}
	hash := sha256.New()
	if n, err := io.Copy(hash, io.LimitReader(f, maxDocBytes+1)); err != nil || n != info.Size() ||
		fmt.Sprintf("%x", hash.Sum(nil)) != expected {
		return errDocumentConflict
	}
	return nil
}

func replaceDocument(path, text, baseHash string, original os.FileInfo) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".timber-edit-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(original.Mode().Perm()); err == nil {
		_, err = f.WriteString(text)
	}
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := verifyDocumentBase(path, original, baseHash); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
