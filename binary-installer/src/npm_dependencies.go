package version

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/mod/semver"
)

// lastUnpinnedRelease is the last release whose archive installs npm
// dependencies by version range. Its dependencies come from the npm registry
// at install time, outside the release signature.
const lastUnpinnedRelease = "4.35.1"

// npmInstallArgs returns the npm command for an archive that declares
// dependencies. Releases up to 4.35.1, and canary builds (named by commit,
// several of them unpinned), install as they always have. A later release must
// pin every package in npm-shrinkwrap.json with an integrity hash, so the
// signed archive covers its dependencies too; it is installed with npm ci,
// which installs exactly that file and fails on any mismatch.
func npmInstallArgs(version, packageDir string) ([]string, error) {
	flags := []string{"--no-audit", "--no-fund", "--no-progress"}
	if !releaseVersion.MatchString(version) || semver.Compare("v"+version, "v"+lastUnpinnedRelease) <= 0 {
		return append([]string{"install"}, flags...), nil
	}
	if err := shrinkwrapPinsEverything(packageDir); err != nil {
		return nil, fmt.Errorf("Serverless Framework v%s was not installed: it declares npm dependencies, and releases after %s must pin each one with an integrity hash in npm-shrinkwrap.json (%v). Nothing was installed", version, lastUnpinnedRelease, err)
	}
	return append([]string{"ci"}, flags...), nil
}

// shrinkwrapPinsEverything checks that npm-shrinkwrap.json lists an integrity
// hash for every package npm would download.
func shrinkwrapPinsEverything(packageDir string) error {
	data, err := os.ReadFile(filepath.Join(packageDir, "npm-shrinkwrap.json"))
	if err != nil {
		return fmt.Errorf("no npm-shrinkwrap.json")
	}
	var lock struct {
		LockfileVersion int `json:"lockfileVersion"`
		Packages        map[string]struct {
			Integrity string `json:"integrity"`
			Link      bool   `json:"link"`
			Bundled   bool   `json:"inBundle"`
		} `json:"packages"`
	}
	if err := json.Unmarshal(data, &lock); err != nil {
		return fmt.Errorf("npm-shrinkwrap.json is not valid JSON")
	}
	if lock.LockfileVersion < 2 || lock.Packages == nil {
		return fmt.Errorf("npm-shrinkwrap.json must be lockfileVersion 2 or later")
	}
	for path, pkg := range lock.Packages {
		if path == "" || pkg.Link || pkg.Bundled {
			continue
		}
		if !strings.HasPrefix(pkg.Integrity, "sha512-") {
			return fmt.Errorf("%s has no sha512 integrity hash", path)
		}
	}
	return nil
}
