//go:build windows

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
	"time"
)

func readOSRelease() string {
	out, err := exec.Command("cmd", "/C", "ver").Output()
	if err == nil && len(out) > 0 {
		return strings.TrimSpace(string(out))
	}
	return "Windows " + runtime.GOARCH
}

func readKernel() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

func readDiskPercent() *float64 {
	out, err := exec.Command(
		"powershell",
		"-NoProfile",
		"-Command",
		"(Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='C:'\" | ForEach-Object { [math]::Round((($_.Size - $_.FreeSpace)/$_.Size)*100, 1) })",
	).Output()
	if err != nil {
		return nil
	}
	val, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		return nil
	}
	return &val
}

func readMemPercent() *float64 {
	out, err := exec.Command(
		"powershell",
		"-NoProfile",
		"-Command",
		"(Get-CimInstance Win32_OperatingSystem | ForEach-Object { [math]::Round((($_.TotalVisibleMemorySize - $_.FreePhysicalMemory)/$_.TotalVisibleMemorySize)*100, 1) })",
	).Output()
	if err != nil {
		return nil
	}
	val, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		return nil
	}
	return &val
}

func executeCommand(command string, timeoutSec int) (int, int64, string, string) {
	if timeoutSec <= 0 {
		timeoutSec = 15
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSec)*time.Second)
	defer cancel()

	start := time.Now()
	cmd := exec.CommandContext(ctx, "cmd", "/C", command)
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

func installSelf(serverURL string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	targetDir := `C:\ProgramData\ONGC`
	if err := os.MkdirAll(targetDir, 0755); err != nil {
		return err
	}
	targetBin := filepath.Join(targetDir, "ongc-agent.exe")

	src, err := os.Open(exe)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(targetBin, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	dst.Close()

	taskCmd := fmt.Sprintf(`"%s" -server %s`, targetBin, serverURL)
	if out, err := exec.Command(
		"schtasks", "/create", "/tn", "ONGC-Infra-Agent",
		"/tr", taskCmd, "/sc", "onstart", "/ru", "SYSTEM", "/f",
	).CombinedOutput(); err != nil {
		return fmt.Errorf("schtasks create (run as Administrator): %v (%s)", err, string(out))
	}
	_ = exec.Command("schtasks", "/run", "/tn", "ONGC-Infra-Agent").Run()
	return nil
}
