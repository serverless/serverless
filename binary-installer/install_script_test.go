package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The install script runs only on Linux and macOS.
func skipUnlessUnix(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("install.sh runs on Linux and macOS only")
	}
}

func writeBuilds(t *testing.T, version string) string {
	t.Helper()
	dir := t.TempDir()
	for _, p := range []string{"linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"} {
		os.WriteFile(filepath.Join(dir, fmt.Sprintf("serverless-%s-%s", version, p)), []byte("build "+p), 0o755)
	}
	return dir
}

func fill(t *testing.T, version, builds string) (string, error) {
	t.Helper()
	out := filepath.Join(t.TempDir(), "install.sh")
	cmd := exec.Command("bash", "scripts/fill-install-script.sh", version, builds, out)
	b, err := cmd.CombinedOutput()
	if err != nil {
		return string(b), err
	}
	return out, nil
}

// runInstaller runs an install script with a stand-in curl that writes the
// bytes of serve to its -o file and records the URL it was asked for.
func runInstaller(t *testing.T, script string, serve []byte) (string, string, error) {
	t.Helper()
	home := t.TempDir()
	bin := t.TempDir()
	served := filepath.Join(bin, "served")
	os.WriteFile(served, serve, 0o644)
	curl := "#!/bin/bash\nout=\nwhile [ $# -gt 0 ]; do case \"$1\" in -o) out=$2; shift;; http*) echo \"$1\" > \"" + bin + "/url\";; esac; shift; done\ncp \"" + served + "\" \"$out\"\n"
	if serve == nil {
		// curl --fail exits 22 when the server answers with an error status.
		curl = "#!/bin/bash\nexit 22\n"
	}
	os.WriteFile(filepath.Join(bin, "curl"), []byte(curl), 0o755)
	cmd := exec.Command("bash", script)
	cmd.Env = []string{"HOME=" + home, "SHELL=/usr/bin/true", "PATH=" + bin + ":/usr/bin:/bin"}
	b, err := cmd.CombinedOutput()
	url, _ := os.ReadFile(filepath.Join(bin, "url"))
	if err == nil {
		installed, readErr := os.ReadFile(filepath.Join(home, ".serverless/bin/serverless"))
		if readErr != nil {
			return string(b), string(url), readErr
		}
		return string(installed), strings.TrimSpace(string(url)), nil
	}
	if _, statErr := os.Stat(filepath.Join(home, ".serverless/bin/serverless")); statErr == nil {
		t.Fatal("installed a binary after a failed check")
	}
	return string(b), strings.TrimSpace(string(url)), err
}

func thisPlatform() string { return runtime.GOOS + "-" + runtime.GOARCH }

func TestFilledInstallScriptInstallsTheExactBuild(t *testing.T) {
	skipUnlessUnix(t)
	builds := writeBuilds(t, "1.2.3")
	script, err := fill(t, "1.2.3", builds)
	if err != nil {
		t.Fatalf("%v: %s", err, script)
	}
	body, _ := os.ReadFile(script)
	sum := sha256.Sum256([]byte("build " + thisPlatform()))
	if strings.Contains(string(body), "__SHA256") || !strings.Contains(string(body), fmt.Sprintf("%x", sum)) {
		t.Fatal("placeholders not filled")
	}
	installed, url, err := runInstaller(t, script, []byte("build "+thisPlatform()))
	if err != nil {
		t.Fatalf("%v: %s", err, installed)
	}
	if installed != "build "+thisPlatform() || !strings.HasSuffix(url, "/installer-builds/serverless-1.2.3-"+thisPlatform()) {
		t.Fatalf("installed %q from %q", installed, url)
	}
}

func TestFilledInstallScriptRefusesAChangedBuild(t *testing.T) {
	skipUnlessUnix(t)
	script, err := fill(t, "1.2.3", writeBuilds(t, "1.2.3"))
	if err != nil {
		t.Fatal(err)
	}
	out, _, err := runInstaller(t, script, []byte("changed"))
	if err == nil || !strings.Contains(out, "Nothing was installed (LAUNCHER_SIGNATURE_INVALID)") {
		t.Fatalf("got %v: %s", err, out)
	}
}

// A copy taken from the repository installs the current build, as before.
func TestUnfilledInstallScriptInstallsTheCurrentBuild(t *testing.T) {
	skipUnlessUnix(t)
	installed, url, err := runInstaller(t, "install.sh", []byte("current"))
	if err != nil || installed != "current" || !strings.HasSuffix(url, "/installer-builds/serverless-"+thisPlatform()) {
		t.Fatalf("got %q from %q: %v", installed, url, err)
	}
}

func TestFillRefusesAMissingBuildOrABadVersion(t *testing.T) {
	skipUnlessUnix(t)
	builds := writeBuilds(t, "1.2.3")
	os.Remove(filepath.Join(builds, "serverless-1.2.3-darwin-arm64"))
	if out, err := fill(t, "1.2.3", builds); err == nil || !strings.Contains(out, "Missing build") {
		t.Fatalf("got %v: %s", err, out)
	}
	if out, err := fill(t, "latest", writeBuilds(t, "1.2.3")); err == nil || !strings.Contains(out, "Not a launcher version") {
		t.Fatalf("got %v: %s", err, out)
	}
}

// A build that cannot be downloaded is reported, not left to a silent exit.
func TestInstallScriptExplainsAFailedDownload(t *testing.T) {
	skipUnlessUnix(t)
	script, err := fill(t, "1.2.3", writeBuilds(t, "1.2.3"))
	if err != nil {
		t.Fatal(err)
	}
	out, _, err := runInstaller(t, script, nil)
	if err == nil || !strings.Contains(out, "serverless-1.2.3-"+thisPlatform()+" could not be downloaded. Nothing was installed.") {
		t.Fatalf("got %v: %s", err, out)
	}
}
