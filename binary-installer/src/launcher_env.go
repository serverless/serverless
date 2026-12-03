package version

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// verificationRecordName is the file in a release folder that records how its
// archive was checked when it was installed.
const verificationRecordName = ".launcher-verification"

func writeVerificationRecord(releasePath, state string) error {
	return os.WriteFile(filepath.Join(releasePath, verificationRecordName), []byte(state+"\n"), 0644)
}

// readVerificationRecord returns verified or skipped as recorded at install,
// and unknown for a release installed by a launcher without download checks.
func readVerificationRecord(releasePath string) string {
	b, err := os.ReadFile(filepath.Join(releasePath, verificationRecordName))
	if err != nil {
		return VerificationUnknown
	}
	switch state := strings.TrimSpace(string(b)); state {
	case VerificationVerified, VerificationSkipped:
		return state
	}
	return VerificationUnknown
}

var launcherVersionFormat = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// LauncherEnv is what the launcher tells the Framework release it starts, for
// the Framework's analytics only: SLS_LAUNCHER_VERSION, this launcher's
// version (omitted for a development build), and SLS_LAUNCHER_VERIFICATION,
// how the release's archive was checked when it was installed.
func LauncherEnv(releasePath string) []string {
	env := []string{"SLS_LAUNCHER_VERIFICATION=" + readVerificationRecord(releasePath)}
	if launcherVersionFormat.MatchString(LauncherVersion) {
		env = append(env, "SLS_LAUNCHER_VERSION="+LauncherVersion)
	}
	return env
}
