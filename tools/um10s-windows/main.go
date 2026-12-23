// Windows helper for the UM10S V1.2 telephony collection. The plugin owns stdin.
package main

import (
	"fmt"
	"os"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	hid      = windows.NewLazySystemDLL("hid.dll")
	getGUID  = hid.NewProc("HidD_GetHidGuid")
	getData  = hid.NewProc("HidD_GetPreparsedData")
	freeData = hid.NewProc("HidD_FreePreparsedData")
	getCaps  = hid.NewProc("HidP_GetCaps")
)

type microphone struct {
	handle        windows.Handle
	input, output []byte
	muted         bool
}

func openMic() *microphone {
	var guid windows.GUID
	getGUID.Call(uintptr(unsafe.Pointer(&guid)))
	paths, err := windows.CM_Get_Device_Interface_List("", &guid, windows.CM_GET_DEVICE_INTERFACE_LIST_PRESENT)
	if err != nil {
		return nil
	}
	for _, path := range paths {
		if !strings.Contains(strings.ToLower(path), "vid_cafe&pid_b20a") {
			continue
		}
		name, err := windows.UTF16PtrFromString(path)
		if err != nil {
			continue
		}
		h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
		if err != nil {
			continue
		}
		var data uintptr
		if ok, _, _ := getData.Call(uintptr(h), uintptr(unsafe.Pointer(&data))); byte(ok) != 0 {
			// HIDP_CAPS starts with usage, page and the three report lengths (in bytes, including ID).
			var caps [32]uint16
			status, _, _ := getCaps.Call(data, uintptr(unsafe.Pointer(&caps)))
			freeData.Call(data)
			if uint32(status) == 0x00110000 && caps[0] == 5 && caps[1] == 0x0b && caps[2] >= 2 && caps[3] >= 2 {
				return &microphone{handle: h, input: make([]byte, caps[2]), output: make([]byte, caps[3])}
			}
		}
		windows.CloseHandle(h)
	}
	return nil
}

// A button read can stay pending for the entire meeting. Writes must still
// reach the device on an unmute command or when the plugin releases Off-Hook.
func (m *microphone) set(offHook, mute bool) bool {
	m.output[0], m.output[1] = 1, 0
	if offHook {
		m.output[1] |= 1
	}
	if mute {
		m.output[1] |= 2
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(event)
	op := windows.Overlapped{HEvent: event}
	var n uint32
	err = windows.WriteFile(m.handle, m.output, &n, &op)
	if err == windows.ERROR_IO_PENDING {
		err = windows.GetOverlappedResult(m.handle, &op, &n, true)
	}
	if err != nil || int(n) != len(m.output) {
		return false
	}
	m.muted = mute
	return true
}

func (m *microphone) listen(commands <-chan byte) (quit bool) {
	defer windows.CloseHandle(m.handle)
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		fmt.Println("error")
		return false
	}
	defer windows.CloseHandle(event)
	if !m.set(true, false) {
		fmt.Println("error")
		return false
	}
	defer func() {
		if quit {
			m.set(false, m.muted)
		}
	}()
	var single <-chan time.Time
	for {
		op := windows.Overlapped{HEvent: event}
		var n uint32
		err = windows.ReadFile(m.handle, m.input, &n, &op)
		if err != nil && err != windows.ERROR_IO_PENDING {
			return false
		}
		done := make(chan error, 1)
		go func() { done <- windows.GetOverlappedResult(m.handle, &op, &n, true) }()
	wait:
		for {
			select {
			case cmd, ok := <-commands:
				if !ok {
					windows.CancelIoEx(m.handle, &op)
					<-done
					return true
				}
				if cmd == 'u' {
					if m.set(true, false) {
						fmt.Println("unmuted")
					} else {
						fmt.Println("error")
					}
				}
			case <-single:
				single = nil
				if !m.set(true, !m.muted) {
					fmt.Println("error")
				} else if m.muted {
					fmt.Println("mute")
				} else {
					fmt.Println("unmute")
				}
			case err := <-done:
				if err != nil || n < 2 {
					return false
				}
				if m.input[0] == 1 && m.input[1] == 3 {
					if single != nil {
						single = nil
						fmt.Println("double")
					} else {
						single = time.After(450 * time.Millisecond)
					}
				}
				break wait
			}
		}
	}
}

func main() {
	commands := make(chan byte)
	go func() {
		defer close(commands)
		var b [1]byte
		for {
			if _, err := os.Stdin.Read(b[:]); err != nil {
				return
			}
			commands <- b[0]
		}
	}()
	for {
		if m := openMic(); m != nil {
			if m.listen(commands) {
				return
			}
			fmt.Println("disconnected")
		}
		select {
		case _, ok := <-commands:
			if !ok {
				return
			}
			fmt.Println("disconnected")
		case <-time.After(time.Second):
		}
	}
}
