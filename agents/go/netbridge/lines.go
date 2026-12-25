package netbridge

import (
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
)

const (
	maxLines  = 5
	maxFrames = 100
)

type line struct {
	File string `json:"file"`
	Line int    `json:"line,omitempty"`
	Name string `json:"name,omitempty"`
}

// Lines are where a call was made.
type Lines struct{ callers []uintptr }

// Here is where this was called.
func Here() *Lines {
	callers := make([]uintptr, maxFrames)
	return &Lines{callers[:runtime.Callers(2, callers)]}
}

// ofApp has those of the app. If there are none, it has that of the package that made the call.
func (l *Lines) ofApp() (lines []line) {
	defer Quiet()
	var library []line
	if len(l.callers) == 0 {
		return nil
	}
	frames := runtime.CallersFrames(l.callers)
	for more := true; more && len(lines) < maxLines; {
		var frame runtime.Frame
		frame, more = frames.Next()
		file, isApp := fileOfApp(frame.File)
		if isApp {
			lines = append(lines, line{file, frame.Line, nameOf(frame.Function)})
		} else if library == nil && !isStandard(frame.File) {
			library = []line{{frame.File, frame.Line, nameOf(frame.Function)}}
		}
	}
	if lines == nil {
		return library
	}
	return lines
}

// example.com/shop/api.(*Client).Get, without what is in front of the package.
func nameOf(function string) string {
	name := function[strings.LastIndexByte(function, '/')+1:]
	if _, rest, ok := strings.Cut(name, "."); ok {
		name = rest
	}
	return strings.NewReplacer("(*", "", ")", "").Replace(name)
}

// isStandard says whether a file is one of Go itself. With -trimpath its path has no folder in front of the package.
func isStandard(file string) bool {
	if filepath.IsAbs(file) {
		return strings.HasPrefix(file, goRoot+"/")
	}
	first, _, _ := strings.Cut(file, "/")
	return !strings.Contains(first, ".") && first != mainModule().path
}

type module struct{ path, folder string }

// mainModule is that of the app, with its folder if this runs in there.
var mainModule = sync.OnceValue(func() (main module) {
	defer Quiet()
	info, ok := debug.ReadBuildInfo()
	if !ok || info.Main.Path == "" {
		return module{path: "command-line-arguments"}
	}
	main.path = info.Main.Path
	folder, err := os.Getwd()
	for err == nil {
		text, _ := os.ReadFile(filepath.Join(folder, "go.mod"))
		if strings.Contains(string(text), "module "+main.path) {
			main.folder = folder
			break
		}
		if filepath.Dir(folder) == folder {
			break
		}
		folder = filepath.Dir(folder)
	}
	return main
})

func fileOfApp(file string) (string, bool) {
	if file == "" || strings.Contains(file, "/vendor/") || strings.HasSuffix(file, "_testmain.go") || file == "_cgo_gotypes.go" || file[0] == '<' {
		return "", false
	}
	if filepath.IsAbs(file) {
		for _, folder := range [...]string{goRoot, moduleCache, ownCache} {
			if folder != "" && strings.HasPrefix(file, folder+"/") {
				return "", false
			}
		}
		return file, true
	}
	if rest, ok := strings.CutPrefix(file, "./"); ok {
		return rest, true
	}
	main := mainModule()
	if rest, ok := strings.CutPrefix(file, main.path+"/"); ok {
		if main.folder != "" {
			return filepath.Join(main.folder, rest), true
		}
		return file, true
	}
	return "", false
}
