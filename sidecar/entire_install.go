package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Official Entire release assets, pinned together with their published SHA-256.
const managedEntireVersion = "v0.13.5"

var entireDigests = map[string]string{
	"darwin_amd64":  "abeb18013c363044ab65de6986dfe41ae0f578fd7aaf8807d48eb4ed61021373",
	"darwin_arm64":  "8132e2b5fe4c444d047c6f7cea483af5d77e5d4fdb6a6ea1c7cea3e547ca23e1",
	"linux_amd64":   "b32753f75e2b9deab57b501d790cec74878fca9df687acd3eded8e1248ba8b9f",
	"linux_arm64":   "25f9ef3bf5ddd6d5ac0bb89410d0f60dba94239c63b0e046c60b8823203a6b49",
	"windows_amd64": "e6f28517a58bac19d4860ccd61b08e02485b5b89d26a352a8bece0ef1ab26687",
	"windows_arm64": "b0d63cbd4d9ec93e94c4bd4c23424ccc668ed50eff73debfc84c00625a4e43ce",
}

var entireDownloads sync.Map

func entireBinary() string {
	if runtime.GOOS == "windows" {
		return "entire.exe"
	}
	return "entire"
}

func (s *server) entireManagedDir() string {
	return filepath.Join(filepath.Dir(s.registry.file), "tools", "entire", managedEntireVersion)
}

func (s *server) entireCLI() (string, error) {
	if cli, err := exec.LookPath("entire"); err == nil {
		return cli, nil
	}
	for _, cli := range []string{filepath.Join(s.entireManagedDir(), entireBinary()),
		filepath.Join(os.Getenv("USERPROFILE"), ".local", "bin", entireBinary()),
		filepath.Join(os.Getenv("HOME"), ".local", "bin", entireBinary())} {
		if !filepath.IsAbs(cli) {
			continue
		}
		if info, err := os.Stat(cli); err == nil && info.Mode().IsRegular() {
			return cli, nil
		}
	}
	return "", exec.ErrNotFound
}

func unpackEntire(archive []byte, zipped bool, binary string, output string) error {
	helper := strings.Replace(binary, "entire", "git-remote-entire", 1)
	allowed := map[string]bool{binary: true, helper: true, "LICENSE": true, "LICENSE.md": true, "NOTICE": true}
	seen := map[string]bool{}
	var executable []byte
	entry := func(name string, size int64, input io.Reader) error {
		name = path.Base(strings.ReplaceAll(name, "\\", "/"))
		if !allowed[name] {
			return nil
		}
		if size < 1 || size > 94<<20 || seen[name] {
			return fmt.Errorf("Entire 安装包内容无效")
		}
		seen[name] = true
		if name == binary {
			data, err := io.ReadAll(io.LimitReader(input, size+1))
			if err != nil || int64(len(data)) != size {
				return fmt.Errorf("Entire CLI 内容不完整")
			}
			executable = data
			return nil
		}
		out := filepath.Join(output, name)
		if err := knowledgeAtomicFile(out, func(w io.Writer) error {
			_, err := io.CopyN(w, input, size)
			return err
		}); err != nil {
			return err
		}
		if name == helper {
			return os.Chmod(out, 0o700)
		}
		return nil
	}
	if zipped {
		reader, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
		if err != nil {
			return err
		}
		for _, item := range reader.File {
			if !allowed[path.Base(item.Name)] || !item.Mode().IsRegular() {
				continue
			}
			data, err := item.Open()
			if err != nil {
				return err
			}
			err = entry(item.Name, int64(item.UncompressedSize64), data)
			_ = data.Close()
			if err != nil {
				return err
			}
		}
	} else {
		data, err := gzip.NewReader(bytes.NewReader(archive))
		if err != nil {
			return err
		}
		defer data.Close()
		reader := tar.NewReader(data)
		for {
			item, err := reader.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return err
			}
			if item.Typeflag == tar.TypeReg {
				if err := entry(item.Name, item.Size, reader); err != nil {
					return err
				}
			}
		}
	}
	if len(executable) == 0 {
		return fmt.Errorf("安装包缺少 Entire CLI")
	}
	file := filepath.Join(output, binary)
	return knowledgeAtomicFile(file, func(w io.Writer) error {
		if f, ok := w.(*os.File); ok {
			if err := f.Chmod(0o700); err != nil {
				return err
			}
		}
		_, err := w.Write(executable)
		return err
	})
}

func (s *server) handleEntireInstall(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	root, err := entireRepoRoot(r.Context(), p.Path)
	if err != nil {
		writeError(w, 400, "当前项目不是 Git 仓库")
		return
	}
	if cli, err := s.entireCLI(); err == nil {
		writeJSON(w, 200, readEntireSetup(r.Context(), root, cli))
		return
	}
	platform := runtime.GOOS + "_" + runtime.GOARCH
	digest, supported := entireDigests[platform]
	if !supported {
		writeError(w, 422, "此平台请按 Entire 官方说明安装")
		return
	}
	output := s.entireManagedDir()
	if _, active := entireDownloads.LoadOrStore(output, true); active {
		writeError(w, 409, "Entire 正在下载")
		return
	}
	defer entireDownloads.Delete(output)
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Minute)
	defer cancel()
	zipped := runtime.GOOS == "windows"
	suffix := ".tar.gz"
	if zipped {
		suffix = ".zip"
	}
	url := "https://github.com/entireio/cli/releases/download/" + managedEntireVersion + "/entire_" + platform + suffix
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		writeError(w, 502, "无法从 GitHub 下载 Entire，请检查网络后重试")
		return
	}
	defer response.Body.Close()
	const cap = 48 << 20
	if response.StatusCode != http.StatusOK || response.ContentLength > cap {
		writeError(w, 502, "Entire 下载地址暂不可用")
		return
	}
	archive, err := io.ReadAll(io.LimitReader(response.Body, cap+1))
	if err != nil {
		writeError(w, 502, "Entire 安装包未下载完整，请检查网络后重试")
		return
	}
	if len(archive) > cap || fmt.Sprintf("%x", sha256.Sum256(archive)) != digest {
		writeError(w, 502, "Entire 安装包校验失败，未安装")
		return
	}
	if err := unpackEntire(archive, zipped, entireBinary(), output); err != nil {
		writeError(w, 500, "无法写入 Timber 工具目录："+err.Error())
		return
	}
	writeJSON(w, 200, readEntireSetup(ctx, root, filepath.Join(output, entireBinary())))
}
