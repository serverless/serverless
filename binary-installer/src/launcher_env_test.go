package version

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLauncherEnvReportsTheRecordedVerification(t *testing.T) {
	orig := LauncherVersion
	t.Cleanup(func() { LauncherVersion = orig })
	LauncherVersion = "1.2.3"

	for _, state := range []string{VerificationVerified, VerificationSkipped} {
		dir := t.TempDir()
		if err := writeVerificationRecord(dir, state); err != nil {
			t.Fatal(err)
		}
		got := LauncherEnv(dir)
		want := []string{"SLS_LAUNCHER_VERIFICATION=" + state, "SLS_LAUNCHER_VERSION=1.2.3"}
		if !slices.Equal(got, want) {
			t.Errorf("got %v, want %v", got, want)
		}
	}
}

func TestLauncherEnvReportsUnknownWithoutAValidRecord(t *testing.T) {
	missing := t.TempDir()
	tampered := t.TempDir()
	if err := os.WriteFile(filepath.Join(tampered, verificationRecordName), []byte("trust me\n"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{missing, tampered} {
		if got := LauncherEnv(dir)[0]; got != "SLS_LAUNCHER_VERIFICATION=unknown" {
			t.Errorf("got %q", got)
		}
	}
}

func TestLauncherEnvOmitsTheVersionOfADevelopmentBuild(t *testing.T) {
	orig := LauncherVersion
	t.Cleanup(func() { LauncherVersion = orig })
	LauncherVersion = "0.0.0-dev"
	if got := LauncherEnv(t.TempDir()); len(got) != 1 {
		t.Fatalf("got %v", got)
	}
}
