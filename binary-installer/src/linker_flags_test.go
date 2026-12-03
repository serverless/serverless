package version

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The release build sets the launcher's version and its versions-list floor
// with -ldflags "-X <package>.<variable>=<value>" (binary-installer/Makefile).
// go build ignores an -X whose package or variable does not exist, or whose
// variable is not a string set by a constant, without any error, so a renamed
// variable or a moved package would ship a launcher as "0.0.0-dev" with floor
// 0. This test fails the release (make test runs before make build-prod)
// instead.
func TestMakefileLinkerFlagsSetRealVariables(t *testing.T) {
	makefile, err := os.ReadFile(filepath.Join("..", "Makefile"))
	if err != nil {
		t.Fatal(err)
	}
	goMod, err := os.ReadFile(filepath.Join("..", "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	module := regexp.MustCompile(`(?m)^module\s+(\S+)`).FindSubmatch(goMod)
	if module == nil {
		t.Fatal("go.mod has no module line")
	}
	thisPackage := string(module[1]) + "/src"

	settable := stringVariablesSetByConstant(t)
	flags := regexp.MustCompile(`-X\s+(\S+)\.(\w+)=`).FindAllSubmatch(makefile, -1)
	set := map[string]bool{}
	for _, f := range flags {
		pkg, name := string(f[1]), string(f[2])
		if pkg != thisPackage {
			t.Errorf("Makefile sets %s.%s, but this package is %s: the flag would be ignored", pkg, name, thisPackage)
			continue
		}
		if !settable[name] {
			t.Errorf("Makefile sets %s.%s, but %s declares no string variable %s set by a constant: the flag would be ignored", pkg, name, thisPackage, name)
			continue
		}
		set[name] = true
	}
	for _, name := range []string{"LauncherVersion", "indexFloor"} {
		if !set[name] {
			t.Errorf("Makefile does not set %s.%s with -X", thisPackage, name)
		}
	}
}

// stringVariablesSetByConstant lists this package's package-level variables
// that -X can set: string variables with no initializer or a string literal.
func stringVariablesSetByConstant(t *testing.T) map[string]bool {
	t.Helper()
	fset := token.NewFileSet()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, path := range files {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range file.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok || gen.Tok != token.VAR {
				continue
			}
			for _, spec := range gen.Specs {
				vs := spec.(*ast.ValueSpec)
				for i, name := range vs.Names {
					if ident, ok := vs.Type.(*ast.Ident); ok && ident.Name == "string" && len(vs.Values) == 0 {
						found[name.Name] = true
						continue
					}
					if vs.Type == nil && i < len(vs.Values) {
						if lit, ok := vs.Values[i].(*ast.BasicLit); ok && lit.Kind == token.STRING {
							found[name.Name] = true
						}
					}
				}
			}
		}
	}
	return found
}
