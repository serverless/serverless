package version

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"

	"sf-core/src/verify"
)

// maxArchiveBytes caps an archive download; releases are about 50 MB.
const maxArchiveBytes = 512 << 20

// disableVerificationEnv turns the check's failures into a warning. Only
// "true" or "1" turn it on: this switch lowers protection, so a stray value
// must not.
const disableVerificationEnv = "SLS_DISABLE_DOWNLOAD_VERIFICATION"

// verifyingDocsURL is the public page with a section per reason code.
const verifyingDocsURL = "https://www.serverless.com/framework/docs/guides/verifying-downloads"

// Verification states a release folder records, and the launcher passes to the
// Framework in SLS_LAUNCHER_VERIFICATION. A release installed by a launcher
// without download checks has no record and reports unknown.
const (
	VerificationVerified = "verified"
	VerificationSkipped  = "skipped"
	VerificationUnknown  = "unknown"
)

// fetchArchive downloads a release archive into dst and returns its
// verification state. Tests replace it.
var fetchArchive = fetchVerifiedArchive

// trustedKeys returns the compiled-in keys for a channel. Tests replace it.
var trustedKeys = verify.TrustedKeys

func channelOf(archiveURL string) string {
	if u, err := url.Parse(archiveURL); err == nil && u.Hostname() == "install.serverless-dev.com" {
		return "canary"
	}
	return "stable"
}

func verificationDisabled() bool {
	v := os.Getenv(disableVerificationEnv)
	return v == "true" || v == "1"
}

// DocsLink is the public page section that explains a reason code.
func DocsLink(code string) string { return docsLink(code) }

func docsLink(code string) string {
	return verifyingDocsURL + "#" + strings.ToLower(strings.ReplaceAll(code, "_", "-"))
}

func fetchVerifiedArchive(ctx context.Context, client *http.Client, archiveURL, dst, version string) (string, error) {
	keys, err := trustedKeys(channelOf(archiveURL))
	if err != nil {
		return "", fmt.Errorf("Serverless Framework v%s was not installed: %w", version, err)
	}
	_, err = verify.FetchVerified(ctx, client, archiveURL, dst, keys, maxArchiveBytes)
	if err == nil {
		return VerificationVerified, nil
	}
	if !verify.IsVerificationError(err) {
		return "", err
	}
	code := err.(*verify.Error).Code
	if !verificationDisabled() {
		return "", fmt.Errorf("Serverless Framework v%s was not installed: %s. Nothing was extracted or run (%s). See %s", version, err.(*verify.Error).Detail, code, docsLink(code))
	}
	fmt.Fprintf(os.Stderr, "Warning: Serverless Framework v%s was installed without verification (%s): the check was skipped because %s is set. See %s\n", version, code, disableVerificationEnv, docsLink(code))
	if err := verify.FetchUnverified(ctx, client, archiveURL, dst, maxArchiveBytes); err != nil {
		return "", err
	}
	return VerificationSkipped, nil
}
