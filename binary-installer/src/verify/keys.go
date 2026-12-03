package verify

import (
	"embed"
	"fmt"
	"io/fs"
	"sort"
)

//go:embed keys
var embedded embed.FS

// TrustedKeys returns the compiled-in keys for a channel ("stable" or
// "canary"), main.pem first.
func TrustedKeys(channel string) ([]Key, error) {
	names, err := fs.Glob(embedded, "keys/"+channel+"/*.pem")
	if err != nil {
		return nil, err
	}
	sort.SliceStable(names, func(i, j int) bool {
		return names[i] == "keys/"+channel+"/main.pem" && names[j] != names[i]
	})
	var pems [][]byte
	for _, name := range names {
		data, err := embedded.ReadFile(name)
		if err != nil {
			return nil, err
		}
		pems = append(pems, data)
	}
	if len(pems) == 0 {
		return nil, fmt.Errorf("this launcher was built without trusted %s keys", channel)
	}
	return ParseKeys(pems...)
}
