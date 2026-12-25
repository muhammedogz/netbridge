package debug

import "strings"

// netbridgeModules is the build info of the program as it is without
// netbridge. src/go-overlay.ts takes a few modules from a folder of its own,
// and what was there instead is in the name of that.
func netbridgeModules(data string) string {
	const start, ours = "\n=>\t", "/netbridge/go/modules/"
	for at := 0; ; {
		i := strings.Index(data[at:], start)
		if i < 0 {
			return data
		}
		i += at
		at = i + len(start)
		line, _, _ := strings.Cut(data[at:], "\n")
		_, inside, _ := strings.Cut(line, ours)
		if parts := strings.Split(inside, "/"); len(parts) > 2 && parts[1] != "long" {
			before := strings.NewReplacer("!", "/", "$", "\t", "&", "\n").Replace(parts[1])
			data = data[:i] + before + data[at+len(line):]
			at = i + len(before)
		}
	}
}
