package verify

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

// PointerName is the file on the install host that names the latest list.
const PointerName = "versions-latest.txt"

const (
	maxPointerBytes = 32
	maxIndexBytes   = 1 << 20
)

// Index is a verified versions list, versions-<n>.json, signed like an archive.
type Index struct {
	Sequence          int      `json:"sequence"`
	SupportedVersions []string `json:"supportedVersions"`
	BlockedVersions   []string `json:"blockedVersions"`
}

// ParseIndex reads a list this launcher verified earlier, from its cache.
func ParseIndex(raw []byte) (*Index, error) {
	var index Index
	if err := json.Unmarshal(raw, &index); err != nil {
		return nil, err
	}
	if index.Sequence < 1 || len(index.SupportedVersions) == 0 {
		return nil, errors.New("not a versions list")
	}
	return &index, nil
}

// FetchIndex reads the pointer at baseURL, then the list it names, and accepts
// the list only when its checksum file verifies with one of keys, names the
// list and matches it, and the sequence inside equals the pointer and is at
// least minSequence: the higher of the floor built into the launcher and the
// newest list this machine has verified. It returns the list and its bytes.
//
// A request that fails in transit, or that the host or a proxy answers with a
// status other than 200, is returned as an error that is not an *Error, so the
// caller can fall back to a list it verified earlier, as launchers always
// have; content that does not verify is an *Error with CodeIndexInvalid.
// UnavailableError is a list file the host or a proxy did not serve.
type UnavailableError struct {
	URL    string
	Status int
}

func (e *UnavailableError) Error() string {
	return fmt.Sprintf("%s returned HTTP %d", e.URL, e.Status)
}

func FetchIndex(ctx context.Context, client *http.Client, baseURL string, keys []Key, minSequence int) (*Index, []byte, string, error) {
	invalid := func(format string, a ...any) error {
		return &Error{CodeIndexInvalid, fmt.Sprintf(format, a...)}
	}
	// fetch returns the body of a 200 response; any other status is an
	// unavailable list, not an invalid one, and so is a failure in transit.
	fetch := func(rawURL string, limit int64) ([]byte, error) {
		body, status, err := fetchSmall(ctx, client, rawURL, limit)
		if errors.Is(err, ErrTooLarge) {
			return nil, invalid("%s is larger than %d bytes", rawURL, limit)
		}
		if err != nil {
			return nil, err
		}
		if status != http.StatusOK {
			return nil, &UnavailableError{URL: rawURL, Status: status}
		}
		return body, nil
	}
	pointerURL := baseURL + "/" + PointerName
	pointer, err := fetch(pointerURL, maxPointerBytes)
	if err != nil {
		return nil, nil, "", err
	}
	text := strings.TrimSpace(string(pointer))
	n, err := strconv.Atoi(text)
	if err != nil || n < 1 || len(text) > 9 {
		return nil, nil, "", invalid("%s does not hold a list number", pointerURL)
	}

	name := fmt.Sprintf("versions-%d.json", n)
	listURL := baseURL + "/" + name
	list, err := fetch(listURL, maxIndexBytes)
	if err != nil {
		return nil, nil, "", err
	}
	checksum, err := fetch(listURL+".sha256", maxChecksumBytes)
	if err != nil {
		return nil, nil, "", err
	}

	var want [32]byte
	verified := false
	var keyID string
	var lastErr error
	for _, key := range keys {
		sigURL := baseURL + "/" + SignatureName(name, key)
		sig, status, err := fetchSmall(ctx, client, sigURL, maxSignatureBytes)
		if errors.Is(err, ErrTooLarge) {
			lastErr = &Error{CodeIndexInvalid, fmt.Sprintf("%s is larger than %d bytes", sigURL, maxSignatureBytes)}
			continue
		}
		if err != nil {
			return nil, nil, "", err
		}
		if status != http.StatusOK {
			continue // not signed by this key; try the next trusted key
		}
		if want, err = Checksum(checksum, sig, key, name); err != nil {
			lastErr = err
			continue
		}
		verified = true
		keyID = key.ID
		break
	}
	if !verified {
		var e *Error
		if errors.As(lastErr, &e) {
			return nil, nil, "", invalid("%s", e.Detail)
		}
		return nil, nil, "", invalid("no signature by a trusted key was found for %s", listURL)
	}
	if got := sha256.Sum256(list); got != want {
		return nil, nil, "", invalid("%s has sha256 %x; its signed checksum is %x", listURL, got, want)
	}

	index, err := ParseIndex(list)
	if err != nil {
		return nil, nil, "", invalid("%s is not a versions list: %v", listURL, err)
	}
	if index.Sequence != n {
		return nil, nil, "", invalid("%s holds list %d, not the list %d the pointer names", listURL, index.Sequence, n)
	}
	if n < minSequence {
		return nil, nil, "", invalid("%s is list %d, older than list %d this launcher has already verified or requires", listURL, n, minSequence)
	}
	return index, list, keyID, nil
}
