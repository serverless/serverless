package verify

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
)

const (
	maxChecksumBytes  = 4 << 10
	maxSignatureBytes = 1 << 10
)

// Result says which key verified a download.
type Result struct {
	KeyID string
}

// FetchVerified downloads the archive at archiveURL into dst, but only after
// its checksum file has verified with one of keys, tried in order, and only
// keeps it when its SHA-256 matches. The archive is read at most maxBytes
// long. On any failure dst is removed. A file that does not verify, or that
// the host does not serve, is an *Error with a reason code; a failure in
// transit or a cancelled context is returned as is.
func FetchVerified(ctx context.Context, client *http.Client, archiveURL, dst string, keys []Key, maxBytes int64) (Result, error) {
	u, err := url.Parse(archiveURL)
	if err != nil {
		return Result{}, err
	}
	name := path.Base(u.Path)

	checksum, status, err := fetchSmall(ctx, client, archiveURL+".sha256", maxChecksumBytes)
	if errors.Is(err, ErrTooLarge) {
		return Result{}, &Error{CodeSignatureUnavailable, fmt.Sprintf("%s.sha256 is larger than %d bytes", archiveURL, maxChecksumBytes)}
	}
	if err != nil {
		// A failure in transit (or a cancelled install) stays what it is:
		// it is not a verification result, so the skip switch never applies
		// to it and an interrupted install is reported as interrupted.
		return Result{}, err
	}
	if status != http.StatusOK {
		return Result{}, &Error{CodeSignatureUnavailable, fmt.Sprintf("%s.sha256 returned HTTP %d", archiveURL, status)}
	}

	var want [32]byte
	var used Key
	var lastErr error
	for _, key := range keys {
		sigURL := archiveURL + ".sha256." + key.ID + ".sig"
		sig, status, err := fetchSmall(ctx, client, sigURL, maxSignatureBytes)
		if errors.Is(err, ErrTooLarge) {
			lastErr = &Error{CodeSignatureInvalid, fmt.Sprintf("%s is larger than %d bytes", sigURL, maxSignatureBytes)}
			continue
		}
		if err != nil {
			return Result{}, err
		}
		if status != http.StatusOK {
			continue // not signed by this key; try the next trusted key
		}
		if want, err = Checksum(checksum, sig, key, name); err != nil {
			lastErr = err
			continue
		}
		used = key
		lastErr = nil
		break
	}
	if used.Pub == nil {
		if lastErr != nil {
			return Result{}, lastErr
		}
		return Result{}, &Error{CodeSignatureUnavailable, fmt.Sprintf("no signature by a trusted key was found for %s", archiveURL)}
	}

	got, size, err := download(ctx, client, archiveURL, dst, maxBytes)
	if err != nil {
		os.Remove(dst)
		return Result{}, err
	}
	if err := Matches(name, got, want, size); err != nil {
		os.Remove(dst)
		return Result{}, err
	}
	return Result{KeyID: used.ID}, nil
}

// FetchUnverified downloads the archive without any check. It is used only
// when the user turned verification off.
func FetchUnverified(ctx context.Context, client *http.Client, archiveURL, dst string, maxBytes int64) error {
	_, _, err := download(ctx, client, archiveURL, dst, maxBytes)
	if err != nil {
		os.Remove(dst)
	}
	return err
}

// ErrTooLarge marks a small file (pointer, checksum, signature, list) that
// came back larger than its limit: a response that is not the file, such as a
// proxy's block page.
var ErrTooLarge = errors.New("response too large")

func fetchSmall(ctx context.Context, client *http.Client, rawURL string, limit int64) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, resp.StatusCode, nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, 0, err
	}
	if int64(len(body)) > limit {
		return nil, 0, fmt.Errorf("%w: larger than %d bytes", ErrTooLarge, limit)
	}
	return body, resp.StatusCode, nil
}

// download writes the archive to dst while hashing it, and stops past maxBytes.
func download(ctx context.Context, client *http.Client, rawURL, dst string, maxBytes int64) ([32]byte, int64, error) {
	var digest [32]byte
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return digest, 0, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return digest, 0, fmt.Errorf("downloading archive from %s: %w", rawURL, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return digest, 0, fmt.Errorf("download failed: GET %s returned %s", rawURL, resp.Status)
	}
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return digest, 0, err
	}
	var h hash.Hash = sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, maxBytes+1))
	closeErr := f.Close()
	if err != nil {
		return digest, n, fmt.Errorf("downloading archive from %s: %w", rawURL, err)
	}
	if closeErr != nil {
		return digest, n, closeErr
	}
	if n > maxBytes {
		return digest, n, &Error{CodeChecksumMismatch, fmt.Sprintf("%s is larger than %d bytes", rawURL, maxBytes)}
	}
	copy(digest[:], h.Sum(nil))
	return digest, n, nil
}

// IsVerificationError reports whether err is a verification failure.
func IsVerificationError(err error) bool {
	var e *Error
	return errors.As(err, &e)
}
