//go:build linux || darwin

package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func readOSRelease() string {
	if runtime.GOOS == "linux" {
		if data, err := os.ReadFile("/etc/redhat-release"); err == nil {
			return strings.TrimSpace(string(data))
		}
		if data, err := os.ReadFile("/etc/os-release"); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				if strings.HasPrefix(line, "PRETTY_NAME=") {
					return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), `"`)
				}
			}
		}
	}
	if runtime.GOOS == "darwin" {
		if out, err := exec.Command("sw_vers", "-productVersion").Output(); err == nil {
			return "macOS " + strings.TrimSpace(string(out))
		}
	}
	return runtime.GOOS + " " + runtime.GOARCH
}

func readKernel() string {
	out, err := exec.Command("uname", "-r").Output()
	if err != nil {
		return runtime.GOARCH
	}
	return strings.TrimSpace(string(out))
}

func readDiskPercent() *float64 {
	var stat syscall.Statfs_t
	if err := syscall.Statfs("/", &stat); err != nil || stat.Blocks == 0 {
		return nil
	}
	used := float64(stat.Blocks-stat.Bfree) / float64(stat.Blocks) * 100.0
	val := float64(int(used*10)) / 10.0
	return &val
}

func readMemPercent() *float64 {
	if runtime.GOOS == "linux" {
		data, err := os.ReadFile("/proc/meminfo")
		if err != nil {
			return nil
		}
		var total, available float64
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			v, _ := strconv.ParseFloat(fields[1], 64)
			if fields[0] == "MemTotal:" {
				total = v
			} else if fields[0] == "MemAvailable:" {
				available = v
			}
		}
		if total <= 0 {
			return nil
		}
		used := (total - available) / total * 100.0
		val := float64(int(used*10)) / 10.0
		return &val
	}
	return nil
}

func executeCommand(command string, timeoutSec int) (int, int64, string, string) {
	if timeoutSec <= 0 {
		timeoutSec = 15
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSec)*time.Second)
	defer cancel()

	start := time.Now()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	elapsed := time.Since(start).Milliseconds()

	exitCode := 0
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			exitCode = 124
		} else if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = 1
		}
	}
	return exitCode, elapsed, truncateOutput(stdout.Bytes()), truncateOutput(stderr.Bytes())
}

func copySelfTo(dstPath string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0755); err != nil {
		return err
	}
	src, err := os.Open(exe)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return err
	}
	defer dst.Close()
	_, err = io.Copy(dst, src)
	return err
}

func installSelf(serverURL string) error {
	if runtime.GOOS == "linux" {
		targetBin := "/usr/local/bin/ongc-agent"
		if err := copySelfTo(targetBin); err != nil {
			return fmt.Errorf("copy binary (run with sudo): %w", err)
		}
		unit := fmt.Sprintf(`[Unit]
Description=ONGC Infra Control Client Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%s -server %s
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`, targetBin, serverURL)
		if err := os.WriteFile("/etc/systemd/system/ongc-agent.service", []byte(unit), 0644); err != nil {
			return fmt.Errorf("write systemd unit: %w", err)
		}
		if out, err := exec.Command("systemctl", "daemon-reload").CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl daemon-reload: %v (%s)", err, string(out))
		}
		if out, err := exec.Command("systemctl", "enable", "--now", "ongc-agent.service").CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl enable: %v (%s)", err, string(out))
		}
		return nil
	}

	// macOS LaunchAgent
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	targetBin := filepath.Join(home, ".ongc-agent", "ongc-agent")
	if err := copySelfTo(targetBin); err != nil {
		return err
	}
	plistPath := filepath.Join(home, "Library", "LaunchAgents", "com.ongc.infra.agent.plist")
	_ = os.MkdirAll(filepath.Dir(plistPath), 0755)
	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.ongc.infra.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>-server</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`, targetBin, serverURL)
	if err := os.WriteFile(plistPath, []byte(plist), 0644); err != nil {
		return err
	}
	_ = exec.Command("launchctl", "unload", plistPath).Run()
	return exec.Command("launchctl", "load", plistPath).Run()
}
