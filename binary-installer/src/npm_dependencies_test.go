package version

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func packageWithShrinkwrap(t *testing.T, shrinkwrap string) string {
	t.Helper()
	dir := t.TempDir()
	if shrinkwrap != "" {
		os.WriteFile(filepath.Join(dir, "npm-shrinkwrap.json"), []byte(shrinkwrap), 0o644)
	}
	return dir
}

const pinnedShrinkwrap = `{"lockfileVersion":3,"packages":{"":{"name":"serverless"},
  "node_modules/a":{"version":"1.0.0","integrity":"sha512-AAAA"},
  "node_modules/a/node_modules/b":{"version":"2.0.0","integrity":"sha512-BBBB"},
  "node_modules/local":{"link":true}}}`

// Every release and canary build that installs today keeps installing the
// same way.
func TestExistingArchivesInstallAsBefore(t *testing.T) {
	for _, version := range []string{"4.0.10", "4.20.0", "4.35.1", "f4ddc12", "37363891", "canary-f4ddc12"} {
		args, err := npmInstallArgs(version, packageWithShrinkwrap(t, ""))
		if err != nil || args[0] != "install" {
			t.Fatalf("%s: got %v, %v", version, args, err)
		}
	}
}

func TestALaterReleaseWithPinnedDependenciesUsesNpmCi(t *testing.T) {
	args, err := npmInstallArgs("4.48.0", packageWithShrinkwrap(t, pinnedShrinkwrap))
	if err != nil || strings.Join(args, " ") != "ci --no-audit --no-fund --no-progress" {
		t.Fatalf("got %v, %v", args, err)
	}
}

func TestALaterReleaseWithUnpinnedDependenciesIsRefused(t *testing.T) {
	cases := map[string]string{
		"no shrinkwrap":     "",
		"missing integrity": `{"lockfileVersion":3,"packages":{"":{},"node_modules/a":{"version":"1.0.0"}}}`,
		"sha1 only":         `{"lockfileVersion":3,"packages":{"":{},"node_modules/a":{"integrity":"sha1-AAAA"}}}`,
		"lockfile v1":       `{"lockfileVersion":1,"dependencies":{"a":{"integrity":"sha512-AAAA"}}}`,
		"not json":          `{`,
	}
	for name, shrinkwrap := range cases {
		_, err := npmInstallArgs("4.36.0", packageWithShrinkwrap(t, shrinkwrap))
		if err == nil || !strings.Contains(err.Error(), "must pin each one with an integrity hash") {
			t.Fatalf("%s: got %v", name, err)
		}
	}
}
