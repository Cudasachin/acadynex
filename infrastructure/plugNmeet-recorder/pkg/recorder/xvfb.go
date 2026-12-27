package recorder

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"time"

	"github.com/mynaparrot/plugnmeet-protocol/plugnmeet"
	"github.com/sirupsen/logrus"
)

// How long to wait for the X server to start answering connections.
const xvfbReadyTimeout = 30 * time.Second

// waitForDisplay blocks until the X server for this display actually accepts
// a connection, and reports whether it did.
//
// The X server only starts listening AFTER the keymap has been compiled
// (xkbcomp), which takes a few hundred milliseconds on a cold container.
// launchXvfb used to return the moment the process was started, so Chrome was
// launched in the same instant, found no X server, and died with "Missing X
// server or $DISPLAY" — which aborted the recording before it began. On a
// warm container the race was usually won by Chrome, which is why this only
// showed up intermittently.
//
// xdpyinfo is the check itself: it opens the display and asks the server for
// its geometry, so it fails until the server is really serving.
func (r *Recorder) waitForDisplay(displayId string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if err := exec.Command("xdpyinfo", "-display", displayId).Run(); err == nil {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// creates a new xvfb display
func (r *Recorder) launchXvfb() error {
	r.displayId = fmt.Sprintf(":%d%d", r.Req.RoomTableId, r.Req.Task)
	log := r.Logger.WithField("displayId", r.displayId)

	args := []string{
		r.displayId,
		"-nocursor",
		"-screen", "0", fmt.Sprintf("%dx%dx24", r.AppCnf.Recorder.Width, r.AppCnf.Recorder.Height),
		"-ac",
		"-nolisten", "tcp",
		"-nolisten", "unix",
		"-dpi", fmt.Sprintf("%d", r.AppCnf.Recorder.XvfbDpi),
		"+extension", "RANDR",
	}
	log.WithField("args", args).Infof("Creating X display")

	xvfb := exec.CommandContext(r.ctx, "Xvfb", args...)
	xvfb.Stderr = &infoLogger{cmd: "xvfb", logger: log}
	if err := xvfb.Start(); err != nil {
		return fmt.Errorf("xvfb failed to start: %w", err)
	}
	r.Lock()
	r.xvfbCmd = xvfb
	r.Unlock()

	// The X server is not usable the instant the process starts — see
	// waitForDisplay. Chrome is launched right after this function returns, so
	// the wait has to happen HERE, not in the Chrome launch path.
	if !r.waitForDisplay(r.displayId, xvfbReadyTimeout) {
		r.Lock()
		if r.xvfbCmd != nil {
			_ = r.xvfbCmd.Process.Kill()
			r.xvfbCmd = nil
		}
		r.Unlock()
		return fmt.Errorf("xvfb display %s did not become ready within %s", r.displayId, xvfbReadyTimeout)
	}
	log.Infoln("X display is ready")

	go func() {
		err := r.xvfbCmd.Wait()
		if err != nil {
			if exitErr, ok := errors.AsType[*exec.ExitError](err); ok {
				// Don't log expected exit codes during a graceful shutdown.
				if exitErr.ExitCode() != -1 && exitErr.ExitCode() != 255 {
					log.Errorf("xvfb exited with unexpected code: %d", exitErr.ExitCode())
				}
			}
			r.Close(plugnmeet.RecordingTasks_STOP, err)
		}
	}()
	return nil
}

func (r *Recorder) closeXvfb(log *logrus.Entry) {
	r.Lock()
	defer r.Unlock()

	if r.xvfbCmd != nil {
		log.Infoln("Closing X display")

		if err := r.xvfbCmd.Process.Signal(os.Interrupt); err != nil && !errors.Is(err, os.ErrProcessDone) {
			log.Errorf("failed to interrupt X display: %v, trying to kill", err)
			_ = r.xvfbCmd.Process.Kill()
		}
		r.xvfbCmd = nil
	}
}
