package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	_ "embed"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

//go:embed payload.tar.gz
var payloadTarGz []byte

func main() {
	installOnly := flag.Bool("install-only", false, "Install files without starting the server")
	customDir := flag.String("dir", "", "Custom installation directory")
	flag.Parse()

	fmt.Println("============================================================")
	fmt.Println("  ONGC Infra Control - RHEL 7.9 / Linux Admin Installer")
	fmt.Println("============================================================")
	fmt.Println()

	installDir := resolveInstallDir(*customDir)
	fmt.Printf("[1/5] Installing to: %s\n", installDir)

	if err := extractTarGz(payloadTarGz, installDir); err != nil {
		fmt.Printf("ERROR: Failed to extract files: %v\n", err)
		os.Exit(1)
	}

	fmt.Println("[2/5] Creating launcher script...")
	startSh := filepath.Join(installDir, "start-ongc-admin.sh")
	if err := writeLauncherSh(installDir, startSh); err != nil {
		fmt.Printf("ERROR: Failed to create launcher script: %v\n", err)
		os.Exit(1)
	}

	fmt.Println("[3/5] Checking / installing Ollama + qwen3:4b...")
	ensureOllama()

	fmt.Println("[4/5] Configuring firewall & systemd service (if root)...")
	serviceInstalled := configureSystem(installDir, startSh)

	fmt.Println("[5/5] Installation complete!")
	fmt.Println()
	fmt.Println("  Dashboard URL (local):  http://localhost:8000")
	for _, ip := range localIPv4s() {
		fmt.Printf("  LAN URL (for clients):  http://%s:8000\n", ip)
	}
	fmt.Println("  Default login:          admin / admin123")
	fmt.Printf("  Manual start script:    %s\n", startSh)
	fmt.Println()

	if *installOnly {
		return
	}

	if serviceInstalled {
		fmt.Println("ONGC Infra Control Admin is now running as systemd service 'ongc-admin'!")
		fmt.Println("Check status anytime with: systemctl status ongc-admin")
		return
	}

	fmt.Println("Starting ONGC Infra Control Admin Server in foreground (Ctrl+C to stop)...")
	cmd := exec.Command(startSh)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	if err := cmd.Run(); err != nil {
		fmt.Printf("Server exited: %v\n", err)
		os.Exit(1)
	}
}

func resolveInstallDir(custom string) string {
	if custom != "" {
		return custom
	}
	if os.Geteuid() == 0 {
		return "/opt/ongc-infra-control"
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "ongc-infra-control")
}

func extractTarGz(data []byte, dest string) error {
	gzr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	cleanDest := filepath.Clean(dest) + string(os.PathSeparator)

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}

		rel := filepath.Clean(hdr.Name)
		if rel == "." || rel == "" {
			continue
		}
		target := filepath.Join(dest, rel)
		if !strings.HasPrefix(target+string(os.PathSeparator), cleanDest) && target != filepath.Clean(dest) {
			return fmt.Errorf("illegal path in archive: %s", hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			_ = os.Remove(target)
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return err
			}
		case tar.TypeReg:
			// Preserve existing database or session secret on upgrades.
			base := filepath.Base(target)
			if strings.HasPrefix(base, "ras.db") || base == ".session_secret" {
				if _, err := os.Stat(target); err == nil {
					continue
				}
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(hdr.Mode)
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, tr); err != nil {
				_ = out.Close()
				return err
			}
			_ = out.Close()
		}
	}
	return nil
}

func writeLauncherSh(installDir, shPath string) error {
	content := fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail
cd "%s/app/server"
if command -v ollama >/dev/null 2>&1; then
  if ! pgrep -x ollama >/dev/null 2>&1; then
    nohup ollama serve >/tmp/ongc-ollama.log 2>&1 &
    sleep 1
  fi
fi
exec "%s/python/bin/python3" -m uvicorn main:app --host 0.0.0.0 --port 8000
`, installDir, installDir)
	return os.WriteFile(shPath, []byte(content), 0o755)
}

func ensureOllama() {
	ollamaBin, err := exec.LookPath("ollama")
	if err != nil {
		exePath, _ := os.Executable()
		sidecar := filepath.Join(filepath.Dir(exePath), "ollama-linux-amd64.tgz")
		if _, statErr := os.Stat(sidecar); statErr == nil && os.Geteuid() == 0 {
			fmt.Printf("  Found offline Ollama archive: %s\n", sidecar)
			if err := exec.Command("tar", "-C", "/usr", "-xzf", sidecar).Run(); err != nil {
				fmt.Printf("  Warning: failed to extract %s: %v\n", sidecar, err)
			}
		} else if os.Geteuid() == 0 {
			fmt.Println("  Installing Ollama (requires internet)...")
			cmd := exec.Command("sh", "-c", "curl -fsSL https://ollama.com/install.sh | sh")
			cmd.Stdout = os.Stdout
			cmd.Stderr = os.Stderr
			if err := cmd.Run(); err != nil {
				fmt.Println("  Ollama install skipped (offline or blocked). Continuing with built-in rule fallback.")
				return
			}
		} else {
			fmt.Println("  Note: Run with sudo to auto-install Ollama, or install Ollama separately.")
			return
		}
		ollamaBin, err = exec.LookPath("ollama")
		if err != nil {
			return
		}
	} else {
		fmt.Printf("  Ollama already installed: %s\n", ollamaBin)
	}

	_ = exec.Command("sh", "-c", "pgrep -x ollama >/dev/null 2>&1 || nohup ollama serve >/tmp/ongc-ollama.log 2>&1 &").Run()
	time.Sleep(2 * time.Second)

	out, _ := exec.Command(ollamaBin, "list").Output()
	if !strings.Contains(string(out), "qwen3:4b") {
		fmt.Println("  Pulling AI model qwen3:4b (requires internet, ~2.5 GB)...")
		pullCmd := exec.Command(ollamaBin, "pull", "qwen3:4b")
		pullCmd.Stdout = os.Stdout
		pullCmd.Stderr = os.Stderr
		if err := pullCmd.Run(); err != nil {
			fmt.Println("  Note: Could not pull qwen3:4b (offline?). Copy ~/.ollama/models if offline.")
		}
	} else {
		fmt.Println("  Model qwen3:4b is already available.")
	}
}

func configureSystem(installDir, startSh string) bool {
	if os.Geteuid() != 0 {
		fmt.Println("  Running without root: skipping systemd service & firewalld setup.")
		return false
	}

	// Symlink convenient CLI command
	_ = os.Remove("/usr/local/bin/ongc-admin")
	_ = os.Symlink(startSh, "/usr/local/bin/ongc-admin")

	// Open port 8000 in firewalld if active
	if _, err := exec.LookPath("firewall-cmd"); err == nil {
		_ = exec.Command("firewall-cmd", "--permanent", "--add-port=8000/tcp").Run()
		_ = exec.Command("firewall-cmd", "--reload").Run()
	}

	// Install systemd service if systemd is available
	if _, err := exec.LookPath("systemctl"); err == nil {
		unit := fmt.Sprintf(`[Unit]
Description=ONGC Infra Control Admin Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%s/app/server
ExecStart=%s
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`, installDir, startSh)
		if err := os.WriteFile("/etc/systemd/system/ongc-admin.service", []byte(unit), 0o644); err == nil {
			_ = exec.Command("systemctl", "daemon-reload").Run()
			if err := exec.Command("systemctl", "enable", "--now", "ongc-admin").Run(); err == nil {
				return true
			}
		}
	}
	return false
}

func localIPv4s() []string {
	var ips []string
	ifaces, err := net.Interfaces()
	if err != nil {
		return ips
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			if ipnet, ok := addr.(*net.IPNet); ok {
				if v4 := ipnet.IP.To4(); v4 != nil && !v4.IsLoopback() {
					ips = append(ips, v4.String())
				}
			}
		}
	}
	return ips
}
