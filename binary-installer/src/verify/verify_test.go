package verify

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func newKey(t *testing.T) (*ecdsa.PrivateKey, Key) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	keys, err := ParseKeys(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	if err != nil {
		t.Fatal(err)
	}
	return priv, keys[0]
}

func sign(t *testing.T, priv *ecdsa.PrivateKey, data []byte) []byte {
	t.Helper()
	sum := sha256.Sum256(data)
	der, err := ecdsa.SignASN1(rand.Reader, priv, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return []byte(base64.StdEncoding.EncodeToString(der) + "\n")
}

func checksumFile(data []byte, name string) []byte {
	return []byte(fmt.Sprintf("%x  %s\n", sha256.Sum256(data), name))
}

func code(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func TestChecksumAcceptsAGenuineSignature(t *testing.T) {
	priv, key := newKey(t)
	archive := []byte("archive bytes")
	file := checksumFile(archive, "serverless-4.48.0.tgz")
	want, err := Checksum(file, sign(t, priv, file), key, "serverless-4.48.0.tgz")
	if err != nil {
		t.Fatal(err)
	}
	if err := Matches("serverless-4.48.0.tgz", sha256.Sum256(archive), want, int64(len(archive))); err != nil {
		t.Fatal(err)
	}
}

func TestChecksumRefusesAnotherKey(t *testing.T) {
	priv, _ := newKey(t)
	_, other := newKey(t)
	file := checksumFile([]byte("a"), "serverless-4.48.0.tgz")
	_, err := Checksum(file, sign(t, priv, file), other, "serverless-4.48.0.tgz")
	if code(err) != CodeSignatureInvalid {
		t.Fatalf("got %v", err)
	}
}

func TestChecksumRefusesAChangedFile(t *testing.T) {
	priv, key := newKey(t)
	file := checksumFile([]byte("a"), "serverless-4.48.0.tgz")
	sig := sign(t, priv, file)
	changed := checksumFile([]byte("b"), "serverless-4.48.0.tgz")
	if _, err := Checksum(changed, sig, key, "serverless-4.48.0.tgz"); code(err) != CodeSignatureInvalid {
		t.Fatalf("got %v", err)
	}
}

// A genuine signed checksum for an older release must not pass for a newer one.
func TestChecksumRefusesAGenuineChecksumForAnotherArchive(t *testing.T) {
	priv, key := newKey(t)
	file := checksumFile([]byte("old"), "serverless-4.36.0.tgz")
	_, err := Checksum(file, sign(t, priv, file), key, "serverless-4.48.0.tgz")
	if code(err) != CodeSignatureInvalid || !strings.Contains(err.Error(), "names serverless-4.36.0.tgz") {
		t.Fatalf("got %v", err)
	}
}

func TestChecksumRefusesMoreThanOneLine(t *testing.T) {
	priv, key := newKey(t)
	file := append(checksumFile([]byte("a"), "serverless-4.48.0.tgz"), checksumFile([]byte("b"), "other.tgz")...)
	if _, err := Checksum(file, sign(t, priv, file), key, "serverless-4.48.0.tgz"); code(err) != CodeSignatureInvalid {
		t.Fatalf("got %v", err)
	}
}

func TestChecksumRefusesAMalformedSignature(t *testing.T) {
	_, key := newKey(t)
	file := checksumFile([]byte("a"), "serverless-4.48.0.tgz")
	if _, err := Checksum(file, []byte("not base64!"), key, "serverless-4.48.0.tgz"); code(err) != CodeSignatureInvalid {
		t.Fatalf("got %v", err)
	}
}

func TestMatchesReportsBothDigests(t *testing.T) {
	err := Matches("serverless-4.48.0.tgz", sha256.Sum256([]byte("changed")), sha256.Sum256([]byte("a")), 7)
	if code(err) != CodeChecksumMismatch || !strings.Contains(err.Error(), "7 bytes") {
		t.Fatalf("got %v", err)
	}
}

// The key id must be the one the release pipeline and people compute with
// `openssl pkey -pubin -outform DER | sha256sum | cut -c1-8`.
func TestKeyIDIsTheFirstEightHexOfTheDERDigest(t *testing.T) {
	priv, key := newKey(t)
	der, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	want := fmt.Sprintf("%x", sha256.Sum256(der))[:8]
	if key.ID != want {
		t.Fatalf("key id %s, want %s", key.ID, want)
	}
	if got := SignatureName("serverless-4.48.0.tgz", key); got != "serverless-4.48.0.tgz.sha256."+want+".sig" {
		t.Fatal(got)
	}
}

func TestParseKeysRefusesOtherKeyTypes(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if _, err := ParseKeys(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})); err == nil {
		t.Fatal("accepted a P-384 key")
	}
	if _, err := ParseKeys([]byte("nope")); err == nil {
		t.Fatal("accepted garbage")
	}
}
