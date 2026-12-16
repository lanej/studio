package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"text/template"
)

const codexHookLabel = "com.lanej.stagehand.codex-archive"

var codexHookPlist = template.Must(template.New("codex-archive").Funcs(template.FuncMap{
	"xml": template.HTMLEscapeString,
}).Parse(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{{.Label}}</string>
  <key>ProgramArguments</key>
  <array><string>{{xml .Executable}}</string><string>internal-codex-archive-hook</string></array>
  <key>WorkingDirectory</key><string>{{xml .Home}}</string>
  <key>EnvironmentVariables</key>
  <dict>{{range $key, $value := .Environment}}
    <key>{{$key}}</key><string>{{xml $value}}</string>{{end}}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>ThrottleInterval</key><integer>15</integer>
</dict>
</plist>
`))

type codexHookService struct {
	Label       string
	Executable  string
	Home        string
	Environment map[string]string
}

func codexHookDefinition() (codexHookService, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return codexHookService{}, err
	}

	executable, err := os.Executable()
	if err != nil {
		return codexHookService{}, err
	}

	env := map[string]string{"HOME": home}

	for _, name := range []string{"PATH", "CODEX_HOME", "STAGEHAND_CONFIG", "WORKTREE_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME"} {
		if value := os.Getenv(name); value != "" {
			env[name] = value
		}
	}

	return codexHookService{Label: codexHookLabel, Executable: executable, Home: home, Environment: env}, nil
}

func (p *policy) installCodexHook(args []string) (int, error) {
	f := flags("install-codex-hook")
	preview := f.Bool("print", false, "Print the launchd definition without installing it")

	if err := f.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0, nil
		}

		return 2, err
	}

	if f.NArg() != 0 {
		return 2, errors.New("unexpected Codex hook installer arguments")
	}

	service, err := codexHookDefinition()
	if err != nil {
		return 1, err
	}

	if *preview {
		return 0, codexHookPlist.Execute(os.Stdout, service)
	}

	if runtime.GOOS != "darwin" {
		return 1, errors.New("automatic Codex archive hook installation requires macOS launchd")
	}

	var definition bytes.Buffer
	if err = codexHookPlist.Execute(&definition, service); err != nil {
		return 1, err
	}

	destination := filepath.Join(service.Home, "Library", "LaunchAgents", service.Label+".plist")
	if err = installCodexHookFile(destination, definition.Bytes()); err != nil {
		return 1, err
	}

	if err = bootstrapCodexHook(p.ctx, service.Label, destination); err != nil {
		return 1, err
	}

	_, err = fmt.Fprintf(os.Stdout, "Installed Codex archive hook at %s\n", destination)

	return 0, err
}

func installCodexHookFile(destination string, definition []byte) (resultErr error) {
	root := filepath.Dir(destination)

	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}

	temporary, err := os.CreateTemp(root, ".stagehand-codex-hook-")
	if err != nil {
		return err
	}

	defer func() { resultErr = errors.Join(resultErr, os.Remove(temporary.Name())) }()

	_, err = temporary.Write(definition)
	if err = errors.Join(err, temporary.Close()); err != nil {
		return err
	}

	// Publish a complete definition without overwriting a different job.
	err = os.Link(temporary.Name(), destination)
	if !errors.Is(err, os.ErrExist) {
		return err
	}

	//nolint:gosec // rationale: Compare the exact user-level LaunchAgent definition selected by the installer.
	existing, err := os.ReadFile(destination)
	if err != nil {
		return err
	}

	if !bytes.Equal(existing, definition) {
		return fmt.Errorf("existing Codex hook definition differs at %q", destination)
	}

	return nil
}

func bootstrapCodexHook(ctx context.Context, label, destination string) error {
	domain := "gui/" + strconv.Itoa(os.Getuid())

	//nolint:gosec // rationale: Use the fixed launchctl path and pass the selected label and file as literal arguments.
	if _, err := exec.CommandContext(ctx, "/bin/launchctl", "print", domain+"/"+label).Output(); err == nil {
		return nil
	}

	//nolint:gosec // rationale: Bootstrap the exact definition just installed in the current user's LaunchAgents.
	output, err := exec.CommandContext(ctx, "/bin/launchctl", "bootstrap", domain, destination).CombinedOutput()
	if err != nil {
		return fmt.Errorf("load installed Codex archive hook %q: %w: %s", destination, err, output)
	}

	return nil
}
