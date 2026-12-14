// Remote Administration System — Cross-Platform Go Client Agent (RHEL 7.9, macOS, Windows)
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	agentVersion   = "ras-agent v1.2.1-go"
	maxOutputBytes = 64 * 1024
)

// Can be overridden at build time with:
//
//	-ldflags="-X main.bakedServerURL=ws://<ADMIN_IP>:8000/ws/agent"
var bakedServerURL = "ws://Yeshs-MacBook-Air-5.local:8000/ws/agent"

type OutboundMsg struct {
	Type          string   `json:"type"`
	ClientID      string   `json:"client_id,omitempty"`
	Hostname      string   `json:"hostname,omitempty"`
	IP            string   `json:"ip,omitempty"`
	OSVersion     string   `json:"os_version,omitempty"`
	Kernel        string   `json:"kernel,omitempty"`
	AgentVersion  string   `json:"agent_version,omitempty"`
	Uptime        string   `json:"uptime,omitempty"`
	CPUPercent    *float64 `json:"cpu_percent,omitempty"`
	MemoryPercent *float64 `json:"memory_percent,omitempty"`
	DiskPercent   *float64 `json:"disk_percent,omitempty"`
	RequestID     string   `json:"request_id,omitempty"`
	ExitCode      int      `json:"exit_code,omitempty"`
	DurationMs    int64    `json:"duration_ms,omitempty"`
	Stdout        string   `json:"stdout,omitempty"`
	Stderr        string   `json:"stderr,omitempty"`
}

type InboundMsg struct {
	Type      string `json:"type"`
	RequestID string `json:"request_id"`
	Command   string `json:"command"`
	Timeout   int    `json:"timeout"`
}

func primaryIP() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "127.0.0.1"
	}
	for _, addr := range addrs {
		if ipnet, ok := addr.(*net.IPNet); ok && !ipnet.IP.IsLoopback() && ipnet.IP.To4() != nil {
			return ipnet.IP.String()
		}
	}
	return "127.0.0.1"
}

func truncateOutput(b []byte) string {
	if len(b) <= maxOutputBytes {
		return string(b)
	}
	return string(b[:maxOutputBytes]) + "\n... [output truncated at 64 KB]"
}

type cpuTimes struct {
	busy uint64
	idle uint64
}

func parseCPUTimes(stat string) (cpuTimes, bool) {
	line, _, _ := strings.Cut(stat, "\n")
	fields := strings.Fields(line)
	if len(fields) < 9 || fields[0] != "cpu" {
		return cpuTimes{}, false
	}

	var sample cpuTimes
	// Guest and guest_nice are already included in user and nice.
	for index, field := range fields[1:9] {
		ticks, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return cpuTimes{}, false
		}
		if index == 3 || index == 4 {
			sample.idle += ticks
		} else {
			sample.busy += ticks
		}
	}
	return sample, true
}

func (previous cpuTimes) utilization(next cpuTimes) *float64 {
	if next.busy < previous.busy || next.idle < previous.idle {
		return nil
	}
	busy := next.busy - previous.busy
	idle := next.idle - previous.idle
	if busy+idle == 0 {
		return nil
	}
	percent := 100 * float64(busy) / float64(busy+idle)
	return &percent
}

func readCPUTimes() (cpuTimes, bool) {
	if runtime.GOOS != "linux" {
		return cpuTimes{}, false
	}
	stat, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuTimes{}, false
	}
	return parseCPUTimes(string(stat))
}

func runSession(serverURL, token, hostname string) error {
	headers := http.Header{}
	if token != "" {
		headers.Set("Authorization", "Bearer "+token)
	}

	conn, _, err := websocket.DefaultDialer.Dial(serverURL, headers)
	if err != nil {
		return err
	}
	defer conn.Close()

	reg := OutboundMsg{
		Type:          "register",
		ClientID:      hostname,
		Hostname:      hostname,
		IP:            primaryIP(),
		OSVersion:     readOSRelease(),
		Kernel:        readKernel(),
		AgentVersion:  agentVersion,
		MemoryPercent: readMemPercent(),
		DiskPercent:   readDiskPercent(),
	}
	if err := conn.WriteJSON(reg); err != nil {
		return err
	}

	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		previousCPU, previousCPUValid := readCPUTimes()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				currentCPU, currentCPUValid := readCPUTimes()
				var cpuPercent *float64
				if currentCPUValid && previousCPUValid {
					cpuPercent = previousCPU.utilization(currentCPU)
				}
				previousCPU, previousCPUValid = currentCPU, currentCPUValid
				hb := OutboundMsg{
					Type:          "heartbeat",
					CPUPercent:    cpuPercent,
					MemoryPercent: readMemPercent(),
					DiskPercent:   readDiskPercent(),
				}
				if err := conn.WriteJSON(hb); err != nil {
					return
				}
			}
		}
	}()

	defer close(done)
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		var msg InboundMsg
		if err := json.Unmarshal(raw, &msg); err != nil {
			continue
		}
		if msg.Type == "exec_request" {
			code, dur, out, errOut := executeCommand(msg.Command, msg.Timeout)
			_ = conn.WriteJSON(OutboundMsg{
				Type:       "exec_result",
				RequestID:  msg.RequestID,
				ExitCode:   code,
				DurationMs: dur,
				Stdout:     out,
				Stderr:     errOut,
			})
		}
	}
}

func readConfigFileURL() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	cfgPath := filepath.Join(filepath.Dir(exe), "ongc-agent.conf")
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		return ""
	}
	val := strings.TrimSpace(string(data))
	if val == "" {
		return ""
	}
	if strings.HasPrefix(val, "ws://") || strings.HasPrefix(val, "wss://") {
		return val
	}
	return fmt.Sprintf("ws://%s:8000/ws/agent", val)
}

func main() {
	defaultServer := os.Getenv("RAS_SERVER_URL")
	if defaultServer == "" {
		defaultServer = readConfigFileURL()
	}
	if defaultServer == "" {
		defaultServer = bakedServerURL
	}
	serverURL := flag.String("server", defaultServer, "Central server WebSocket URL")
	adminIP := flag.String("ip", "", "Admin Server IP (shortcut for -server ws://<IP>:8000/ws/agent)")
	token := flag.String("token", os.Getenv("RAS_AGENT_TOKEN"), "Agent authentication token")
	customName := flag.String("name", "", "Optional custom client hostname/ID")
	doInstall := flag.Bool("install", false, "Install as a background startup service and exit")
	flag.Parse()

	resolvedURL := *serverURL
	if strings.TrimSpace(*adminIP) != "" {
		resolvedURL = fmt.Sprintf("ws://%s:8000/ws/agent", strings.TrimSpace(*adminIP))
	}

	if *doInstall {
		if err := installSelf(resolvedURL); err != nil {
			log.Fatalf("Install failed: %v", err)
		}
		log.Printf("Successfully installed and started ONGC agent -> %s", resolvedURL)
		return
	}

	// Interactive one-step installer when launched directly with no flags and no env/config override.
	if flag.NFlag() == 0 && os.Getenv("RAS_SERVER_URL") == "" && readConfigFileURL() == "" {
		fmt.Println("============================================================")
		fmt.Println("  ONGC Infra Control - Client Agent Installer")
		fmt.Println("============================================================")
		fmt.Printf("Default Admin Server: %s\n", bakedServerURL)
		fmt.Print("Enter Admin Server IP (or press Enter for default): ")
		reader := bufio.NewReader(os.Stdin)
		input, _ := reader.ReadString('\n')
		input = strings.TrimSpace(input)
		if input != "" {
			if strings.HasPrefix(input, "ws://") || strings.HasPrefix(input, "wss://") {
				resolvedURL = input
			} else {
				resolvedURL = fmt.Sprintf("ws://%s:8000/ws/agent", input)
			}
		}

		fmt.Printf("\nInstalling background service -> %s ...\n", resolvedURL)
		if err := installSelf(resolvedURL); err != nil {
			fmt.Printf("\nCould not install startup service (%v).\n", err)
			if runtime.GOOS == "windows" {
				fmt.Println("Tip: Right-click and choose 'Run as administrator' for auto-start on boot.")
			} else if runtime.GOOS == "linux" {
				fmt.Println("Tip: Run with 'sudo ./ONGC-Client-RHEL79-Setup' for auto-start on boot.")
			}
			fmt.Println("\nConnecting in foreground for this session instead (Ctrl+C to stop)...")
		} else {
			fmt.Println("\nSUCCESS! Client agent installed and started in the background.")
			fmt.Println("This machine will now appear online in the Admin Dashboard automatically (even after reboot).")
			if runtime.GOOS == "windows" {
				fmt.Print("\nPress Enter to close this window...")
				_, _ = reader.ReadString('\n')
			}
			return
		}
	}

	hostname := *customName
	if hostname == "" {
		var err error
		hostname, err = os.Hostname()
		if err != nil || hostname == "" {
			hostname = "ras-client"
		}
	}

	backoff := 2 * time.Second
	for {
		log.Printf("Connecting to %s as %s...", resolvedURL, hostname)
		err := runSession(resolvedURL, *token, hostname)
		log.Printf("Disconnected (%v). Reconnecting in %s...", err, backoff)
		time.Sleep(backoff)
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}
