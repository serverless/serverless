package version

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"runtime"
	"strings"

	"golang.org/x/mod/semver"

	"sf-core/src/verify"
)

// LauncherVersion is this launcher's version, set at build time with
// -ldflags "-X sf-core/src.LauncherVersion=<version>" from binary-installer/VERSION.
var LauncherVersion = "0.0.0-dev"

// The reason codes when a launcher download is refused: UNAVAILABLE when
// installer-builds/latest.txt or the build's checksum or signature was not
// served, INVALID when what was served does not verify. Unlike the Framework
// checks, SLS_DISABLE_DOWNLOAD_VERIFICATION skips neither: a launcher carries
// the keys that check everything else.
const (
	CodeLauncherSignatureUnavailable = "LAUNCHER_SIGNATURE_UNAVAILABLE"
	CodeLauncherSignatureInvalid     = "LAUNCHER_SIGNATURE_INVALID"
)

const maxLauncherBytes = 128 << 20

// ErrLauncherCurrent means installer-builds/latest.txt names no version newer
// than the running launcher, so nothing was downloaded or replaced.
var ErrLauncherCurrent = errors.New("the launcher is already current")

var releaseVersion = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)

// FetchLatestLauncher downloads the latest launcher for this platform into
// dst: installer-builds/latest.txt names the version, and
// installer-builds/serverless-<version>-<os>-<arch> is kept only after its
// signed checksum verifies with this launcher's own keys. A
// version that is not newer than this launcher's returns ErrLauncherCurrent and
// downloads nothing. It returns the version latest.txt names.
func FetchLatestLauncher(ctx context.Context, client *http.Client, baseURL, dst string) (string, error) {
	pointerURL := baseURL + "/installer-builds/latest.txt"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pointerURL, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetching %s: %w", pointerURL, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64))
	latest := strings.TrimSpace(string(body))
	if resp.StatusCode != http.StatusOK {
		return "", launcherError(CodeLauncherSignatureUnavailable, fmt.Sprintf("%s returned HTTP %d", pointerURL, resp.StatusCode))
	}
	if !releaseVersion.MatchString(latest) {
		return "", launcherError(CodeLauncherSignatureInvalid, fmt.Sprintf("%s did not name a launcher version", pointerURL))
	}
	// A pointer that is not newer (a cache or proxy still serving an earlier
	// latest.txt) means there is nothing to update: the launcher stays as it
	// is, which also refuses any rollback to an older launcher.
	if releaseVersion.MatchString(LauncherVersion) && semver.Compare("v"+latest, "v"+LauncherVersion) <= 0 {
		return latest, ErrLauncherCurrent
	}

	keys, err := trustedKeys(channelOf(baseURL))
	if err != nil {
		return "", err
	}
	binaryURL := fmt.Sprintf("%s/installer-builds/serverless-%s-%s-%s", baseURL, latest, runtime.GOOS, runtime.GOARCH)
	if _, err := verify.FetchVerified(ctx, client, binaryURL, dst, keys, maxLauncherBytes); err != nil {
		var verr *verify.Error
		if !errors.As(err, &verr) {
			return "", err
		}
		code := CodeLauncherSignatureInvalid
		if verr.Code == verify.CodeSignatureUnavailable {
			code = CodeLauncherSignatureUnavailable
		}
		return "", launcherError(code, verr.Detail)
	}
	return latest, nil
}

// LauncherError is a launcher download that was refused; Code is one of the
// CodeLauncher constants.
type LauncherError struct {
	Code   string
	Detail string
}

func (e *LauncherError) Error() string {
	return fmt.Sprintf("the Serverless Framework launcher was not updated: %s. Nothing was replaced (%s). See %s", e.Detail, e.Code, docsLink(e.Code))
}

func launcherError(code, detail string) error {
	return &LauncherError{Code: code, Detail: detail}
}
