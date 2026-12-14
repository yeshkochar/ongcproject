package main

import (
	"archive/zip"
	"bytes"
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

//go:embed payload.zip
var payloadZip []byte

func main() {
	installOnly := flag.Bool("install-only", false, "Install files and shortcuts without launching the server")
	customDir := flag.String("dir", "", "Custom installation directory")
	flag.Parse()

	fmt.Println("============================================================")
	fmt.Println("  ONGC Infra Control - Windows Admin Server Installer")
	fmt.Println("============================================================")
	fmt.Println()

	installDir := resolveInstallDir(*customDir)
	fmt.Printf("[1/4] Installing to: %s\n", installDir)

	if err := extractPayload(payloadZip, installDir); err != nil {
		fmt.Printf("ERROR: Failed to extract files: %v\n", err)
		pauseBeforeExit(1)
	}

	fmt.Println("[2/4] Creating launcher scripts and shortcuts...")
	startBat := filepath.Join(installDir, "start-ongc-admin.bat")
	if err := writeLauncherBat(installDir, startBat); err != nil {
		fmt.Printf("ERROR: Failed to create launcher script: %v\n", err)
		pauseBeforeExit(1)
	}

	createShortcuts(installDir, startBat)

	fmt.Println("[3/5] Checking / installing Ollama + qwen3:4b...")
	ensureOllama(installDir)

	fmt.Println("[4/5] Configuring Windows Firewall for port 8000 (if permitted)...")
	configureFirewall()

	fmt.Println("[5/5] Installation complete!")
	fmt.Println()
	fmt.Println("  Dashboard URL (local):  http://localhost:8000")
	for _, ip := range localIPv4s() {
		fmt.Printf("  LAN URL (for clients):  http://%s:8000\n", ip)
	}
	fmt.Println("  Default login:          admin / admin123")
	fmt.Println("  Desktop shortcut:       ONGC Infra Control Admin")
	fmt.Println()

	if *installOnly {
		return
	}

	fmt.Println("Starting ONGC Infra Control Admin Server...")
	fmt.Println("Keep the server window open while administering clients.")
	fmt.Println()

	// Start the server in a new console window so the installer can open the browser and exit cleanly.
	cmd := exec.Command("cmd", "/c", "start", `"ONGC Infra Control Admin Server"`, startBat)
	if err := cmd.Start(); err != nil {
		fmt.Printf("Could not start in new window (%v). Starting in current window...\n", err)
		runInline(installDir)
		return
	}

	time.Sleep(2 * time.Second)
	_ = exec.Command("cmd", "/c", "start", "", "http://localhost:8000").Start()
}

func resolveInstallDir(custom string) string {
	if custom != "" {
		return custom
	}
	programData := os.Getenv("ProgramData")
	if programData != "" {
		candidate := filepath.Join(programData, "ONGC-Infra-Control")
		if canWriteDir(candidate) {
			return candidate
		}
	}
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData != "" {
		return filepath.Join(localAppData, "ONGC-Infra-Control")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "ONGC-Infra-Control")
}

func canWriteDir(dir string) bool {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	testFile := filepath.Join(dir, ".write_test")
	f, err := os.Create(testFile)
	if err != nil {
		return false
	}
	_ = f.Close()
	_ = os.Remove(testFile)
	return true
}

func extractPayload(data []byte, dest string) error {
	r, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}

	cleanDest := filepath.Clean(dest) + string(os.PathSeparator)

	for _, f := range r.File {
		rel := filepath.FromSlash(f.Name)
		target := filepath.Join(dest, rel)
		if !strings.HasPrefix(filepath.Clean(target)+string(os.PathSeparator), cleanDest) && filepath.Clean(target) != filepath.Clean(dest) {
			return fmt.Errorf("illegal path in archive: %s", f.Name)
		}

		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}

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

		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			_ = rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, rc)
		_ = out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
	}
	return nil
}

func writeLauncherBat(installDir, batPath string) error {
	content := fmt.Sprintf(`@echo off
title ONGC Infra Control Admin Server
cd /d "%s\app\server"
echo ============================================================
echo   ONGC Infra Control - Admin Server
echo ============================================================
echo   Local URL:  http://localhost:8000
echo   Login:      admin / admin123
echo   Press Ctrl+C to stop the server.
echo ============================================================
where ollama >nul 2>&1
if %%errorlevel%%==0 (
  start "" /B ollama serve >nul 2>&1
) else if exist "%%LOCALAPPDATA%%\Programs\Ollama\ollama.exe" (
  start "" /B "%%LOCALAPPDATA%%\Programs\Ollama\ollama.exe" serve >nul 2>&1
)
"%s\python\python.exe" -m uvicorn main:app --host 0.0.0.0 --port 8000
pause
`, installDir, installDir)
	return os.WriteFile(batPath, []byte(content), 0o755)
}

func createShortcuts(installDir, startBat string) {
	psScript := fmt.Sprintf(`
$WshShell = New-Object -ComObject WScript.Shell
$Desktop = [Environment]::GetFolderPath("Desktop")
$StartMenu = [Environment]::GetFolderPath("Programs")
foreach ($Dir in @($Desktop, $StartMenu)) {
  if ($Dir -and (Test-Path $Dir)) {
    $Shortcut = $WshShell.CreateShortcut((Join-Path $Dir "ONGC Infra Control Admin.lnk"))
    $Shortcut.TargetPath = "%s"
    $Shortcut.WorkingDirectory = "%s\app\server"
    $Shortcut.Description = "Start ONGC Infra Control Admin Server"
    $Shortcut.Save()
  }
}
`, startBat, installDir)

	_ = exec.Command("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript).Run()
}

func findOllamaExe() string {
	if p, err := exec.LookPath("ollama"); err == nil {
		return p
	}
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData != "" {
		candidate := filepath.Join(localAppData, "Programs", "Ollama", "ollama.exe")
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return ""
}

func ensureOllama(installDir string) {
	ollamaExe := findOllamaExe()
	if ollamaExe == "" {
		// Check if OllamaSetup.exe is placed next to this installer (for offline installs).
		exePath, _ := os.Executable()
		sidecarSetup := filepath.Join(filepath.Dir(exePath), "OllamaSetup.exe")
		setupPath := sidecarSetup
		if _, err := os.Stat(sidecarSetup); err != nil {
			setupPath = filepath.Join(installDir, "OllamaSetup.exe")
			fmt.Println("  Downloading OllamaSetup.exe (requires internet)...")
			dlCmd := exec.Command(
				"powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
				fmt.Sprintf(`try { Invoke-WebRequest -Uri 'https://ollama.com/download/OllamaSetup.exe' -OutFile '%s' -UseBasicParsing } catch { exit 1 }`, setupPath),
			)
			dlCmd.Stdout = os.Stdout
			dlCmd.Stderr = os.Stderr
			if err := dlCmd.Run(); err != nil {
				fmt.Println("  Ollama download skipped (offline or blocked). Continuing with built-in rule fallback.")
				return
			}
		} else {
			fmt.Printf("  Found local OllamaSetup.exe at %s\n", sidecarSetup)
		}

		fmt.Println("  Installing Ollama silently (this may take a minute)...")
		instCmd := exec.Command(setupPath, "/VERYSILENT", "/NORESTART")
		if err := instCmd.Run(); err != nil {
			fmt.Printf("  Warning: Ollama installer exited with %v. You can run OllamaSetup.exe manually.\n", err)
			return
		}
		if setupPath != sidecarSetup {
			_ = os.Remove(setupPath)
		}
		ollamaExe = findOllamaExe()
	} else {
		fmt.Printf("  Ollama already installed: %s\n", ollamaExe)
	}

	if ollamaExe == "" {
		return
	}

	// Start Ollama daemon briefly and ensure qwen3:4b is pulled.
	_ = exec.Command("cmd", "/c", "start", "", "/B", ollamaExe, "serve").Start()
	time.Sleep(2 * time.Second)

	listOut, _ := exec.Command(ollamaExe, "list").Output()
	if !strings.Contains(string(listOut), "qwen3:4b") {
		fmt.Println("  Pulling AI model qwen3:4b (requires internet, ~2.5 GB)...")
		pullCmd := exec.Command(ollamaExe, "pull", "qwen3:4b")
		pullCmd.Stdout = os.Stdout
		pullCmd.Stderr = os.Stderr
		if err := pullCmd.Run(); err != nil {
			fmt.Println("  Note: Could not pull qwen3:4b (offline?). Copy %USERPROFILE%\\.ollama\\models if offline.")
		}
	} else {
		fmt.Println("  Model qwen3:4b is already available.")
	}
}

func configureFirewall() {
	// Delete existing rule if present, then add clean inbound rule for TCP 8000.
	_ = exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name=ONGC Infra Control Admin (8000)").Run()
	err := exec.Command(
		"netsh", "advfirewall", "firewall", "add", "rule",
		"name=ONGC Infra Control Admin (8000)",
		"dir=in", "action=allow", "protocol=TCP", "localport=8000",
	).Run()
	if err != nil {
		fmt.Println("  Note: Run as Administrator if Windows Firewall blocks client connections on port 8000.")
	}
}

func runInline(installDir string) {
	serverDir := filepath.Join(installDir, "app", "server")
	pyExe := filepath.Join(installDir, "python", "python.exe")
	cmd := exec.Command(pyExe, "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000")
	cmd.Dir = serverDir
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	_ = cmd.Run()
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

func pauseBeforeExit(code int) {
	fmt.Println("Press Enter to exit...")
	_, _ = fmt.Scanln()
	os.Exit(code)
}
