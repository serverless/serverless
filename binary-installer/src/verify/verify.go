// Package verify checks the signed checksums published next to release
// archives: <archive>.sha256, a sha256sum line, and
// <archive>.sha256.<key id>.sig, a base64 ECDSA P-256 signature over that
// file made by one of the keys this launcher trusts.
package verify

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// Reason codes. Each is the anchor of its section on the public
// "Verifying downloads" docs page, so they never change once released.
const (
	CodeSignatureUnavailable = "RELEASE_SIGNATURE_UNAVAILABLE"
	CodeSignatureInvalid     = "RELEASE_SIGNATURE_INVALID"
	CodeChecksumMismatch     = "RELEASE_CHECKSUM_MISMATCH"
	CodeIndexInvalid         = "RELEASE_INDEX_INVALID"
)

// Error is a verification failure with its reason code.
type Error struct {
	Code   string
	Detail string
}

func (e *Error) Error() string { return e.Code + ": " + e.Detail }

// Key is a trusted public key and its key id: the first 8 hex digits of the
// SHA-256 of its DER (SubjectPublicKeyInfo) encoding.
type Key struct {
	ID  string
	Pub *ecdsa.PublicKey
}

// ParseKeys reads PEM public keys, keeping their order: the launcher asks for
// the signature of the first key first.
func ParseKeys(pems ...[]byte) ([]Key, error) {
	var keys []Key
	for _, data := range pems {
		block, _ := pem.Decode(data)
		if block == nil || block.Type != "PUBLIC KEY" {
			return nil, errors.New("not a PEM public key")
		}
		parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		pub, ok := parsed.(*ecdsa.PublicKey)
		if !ok || pub.Curve != elliptic.P256() {
			return nil, errors.New("not an ECDSA P-256 public key")
		}
		sum := sha256.Sum256(block.Bytes)
		keys = append(keys, Key{ID: hex.EncodeToString(sum[:])[:8], Pub: pub})
	}
	if len(keys) == 0 {
		return nil, errors.New("no trusted keys")
	}
	return keys, nil
}

// SignatureName is the published name of an archive's signature by key.
func SignatureName(archive string, key Key) string {
	return archive + ".sha256." + key.ID + ".sig"
}

var checksumLine = regexp.MustCompile(`^([0-9a-f]{64})  (\S+)\n?$`)

// Checksum verifies a checksum file against a signature made by key, and
// returns the SHA-256 it states for archive. The file must be exactly one
// sha256sum line naming archive, so a genuine checksum for another file or
// version cannot be passed off as this one.
func Checksum(file []byte, signature []byte, key Key, archive string) ([32]byte, error) {
	var digest [32]byte
	der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(signature)))
	if err != nil {
		return digest, &Error{CodeSignatureInvalid, fmt.Sprintf("the signature by key %s for %s is not valid base64", key.ID, archive)}
	}
	sum := sha256.Sum256(file)
	if !ecdsa.VerifyASN1(key.Pub, sum[:], der) {
		return digest, &Error{CodeSignatureInvalid, fmt.Sprintf("the checksum file for %s does not verify with key %s", archive, key.ID)}
	}
	m := checksumLine.FindSubmatch(file)
	if m == nil || bytes.Count(file, []byte("\n")) > 1 {
		return digest, &Error{CodeSignatureInvalid, fmt.Sprintf("the signed checksum file for %s is not a single sha256sum line", archive)}
	}
	if string(m[2]) != archive {
		return digest, &Error{CodeSignatureInvalid, fmt.Sprintf("the signed checksum names %s, not %s", m[2], archive)}
	}
	hex.Decode(digest[:], m[1])
	return digest, nil
}

// Matches compares an archive's SHA-256 with the signed one.
func Matches(archive string, got, want [32]byte, size int64) error {
	if got == want {
		return nil
	}
	return &Error{CodeChecksumMismatch, fmt.Sprintf("%s (%d bytes) has sha256 %x; its signed checksum is %x", archive, size, got, want)}
}
