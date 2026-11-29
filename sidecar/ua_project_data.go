package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
)

const uaProjectFolder = ".timber/ua/"

var uaProjectMigration sync.Mutex

func prepareProjectData(root string, folders ...string) error {
	path := root
	for _, part := range append([]string{".timber"}, folders...) {
		path = filepath.Join(path, part)
		if err := os.Mkdir(path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errUAWorkspaceLink
		}
	}
	return nil
}

func (s *server) uaProjectCache(p *Project, file, oldFolder string, limit int) string {
	path := filepath.Join(p.Path, filepath.FromSlash(uaProjectFolder+file))
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return path
	}
	key := sha256.Sum256([]byte(p.ID + "\x00" + p.Path))
	old := filepath.Join(filepath.Dir(s.registry.file), oldFolder, hex.EncodeToString(key[:])+".json")
	if _, err := os.Stat(old); err != nil {
		return path
	}
	uaProjectMigration.Lock()
	defer uaProjectMigration.Unlock()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return path
	}
	raw, err := uaReadWorkspaceFile(filepath.Dir(old), filepath.Base(old), limit)
	if err != nil || prepareProjectData(p.Path, "ua") != nil {
		return path
	}
	ensureGitIgnore(p.Path)
	if err := knowledgeAtomicFile(path, func(w io.Writer) error { _, err := io.WriteString(w, raw); return err }); err == nil {
		_ = os.Remove(old)
	}
	return path
}

func writeUAProjectCache(p *Project, path string, write func(io.Writer) error) error {
	if err := prepareProjectData(p.Path, "ua"); err != nil {
		return err
	}
	ensureGitIgnore(p.Path)
	return knowledgeAtomicFile(path, write)
}

func readUAProjectCache(p *Project, path string, limit int) (string, error) {
	if filepath.Dir(path) != filepath.Join(p.Path, ".timber", "ua") {
		return "", errUAWorkspaceLink
	}
	return uaReadWorkspaceFile(p.Path, uaProjectFolder+filepath.Base(path), limit)
}
