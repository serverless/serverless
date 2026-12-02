package version

import (
	"context"
	"net/http"
	"os"
	"testing"

	"sf-core/src/metadata"
	"sf-core/src/verify"
)

// The install tests serve bare archives; signature checks have their own tests
// (verification_test.go and the verify package), so here the archive is only
// downloaded.
func TestMain(m *testing.M) {
	fetchArchive = func(ctx context.Context, client *http.Client, archiveURL, dst, _ string) (string, error) {
		return VerificationVerified, verify.FetchUnverified(ctx, client, archiveURL, dst, maxArchiveBytes)
	}
	// The existing install tests serve the unsigned versions.json; the signed
	// index has its own tests in index_verification_test.go.
	loadVersionsFile = func(force bool) (*metadata.VersionsFile, error) {
		return getVersionsFileWithURL(versionsFileURL, force)
	}
	os.Exit(m.Run())
}
