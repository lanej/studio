package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/lanej/charmed/collection"
	"github.com/lanej/charmed/text"
	"github.com/lanej/charmed/theme"
	"golang.org/x/term"
)

// The engine emits NUL-delimited, fixed-arity records on a separate pipe.
// Neither the CLI's JSON contract nor its redirected text is a UI protocol.
type pruneEvent struct {
	kind   string
	fields []string
}

var pruneEventArity = map[string]int{
	"phase": 1, "repositories": 4, "pending": 2, "metadata": 3,
	"checking": 3, "row": 12, "summary": 6, "conflict": 3,
	"rechecking": 2, "removed": 2, "retained": 3,
}

func readPruneEvents(input io.Reader, send func(pruneEvent)) error {
	reader := bufio.NewReader(input)
	for {
		kind, err := reader.ReadString(0)
		if errors.Is(err, io.EOF) && kind == "" {
			return nil
		}

		if err != nil {
			return fmt.Errorf("read prune event: %w", err)
		}

		kind = strings.TrimSuffix(kind, "\x00")

		arity, ok := pruneEventArity[kind]
		if !ok {
			return fmt.Errorf("unknown prune event %q", kind)
		}

		event := pruneEvent{kind: kind, fields: make([]string, arity)}
		for i := range event.fields {
			value, readErr := reader.ReadString(0)
			if readErr != nil {
				return fmt.Errorf("incomplete prune %s event: %w", kind, readErr)
			}

			event.fields[i] = strings.TrimSuffix(value, "\x00")
		}

		send(event)
	}
}

type pruneKey struct{ path, repository string }

type pruneViewRow struct {
	key                                                               pruneKey
	base, status, reason, age, size, freshness, session, push, action string
	conflict                                                          string
}

type pruneFinished struct {
	status int
	err    error
}

type pruneApplied struct{ removed []string }

type pruneView struct {
	options       pruneOptions
	palette       theme.Theme
	mono          bool
	width, height int
	phase         string
	order         []pruneKey
	rows          map[pruneKey]*pruneViewRow
	summary       []string
	finished      bool
	status        int
	lastError     string
	finalTail     string
}

func newPruneView(options pruneOptions, width, height int, mono bool) *pruneView {
	return &pruneView{
		options: options,
		width:   width,
		height:  height,
		mono:    mono,
		palette: theme.New(theme.Dark),
		phase:   "Discovering repositories",
		rows:    make(map[pruneKey]*pruneViewRow),
	}
}

func (m *pruneView) Init() tea.Cmd { return nil }

func (m *pruneView) row(fields []string) *pruneViewRow {
	key := pruneKey{fields[0], fields[1]}

	row := m.rows[key]
	if row == nil {
		row = &pruneViewRow{key: key, status: "pending", base: "-", age: "-", size: "-", freshness: "-", session: "-", push: "-"}
		m.rows[key] = row
		m.order = append(m.order, key)
	}

	return row
}

func (m *pruneView) updateEvent(event pruneEvent) {
	f := event.fields
	switch event.kind {
	case "phase":
		m.phase = f[0]
	case "repositories":
		m.phase = fmt.Sprintf("%s repositories %s/%s", f[0], f[1], f[2])
		if f[3] != "0" {
			m.phase += " · " + f[3] + " missing"
		}
	case "pending":
		m.row(f)
	case "metadata":
		r := m.row(f)
		if r.status == "pending" || r.status == "metadata ready" {
			r.status, r.age = "metadata ready", f[2]
		}
	case "checking":
		r := m.row(f)
		r.status, r.base = "checking", f[2]
	case "row":
		r := m.row(f)
		r.base, r.status, r.reason, r.age, r.size, r.freshness, r.session, r.push, r.action = f[2], f[3], f[4], f[5], f[6], f[7], f[8], f[9], f[10]
	case "summary":
		m.summary = f
	case "conflict":
		m.row(f).conflict = f[2]
	case "rechecking":
		m.row(f).status = "rechecking"
	case "removed":
		m.row(f).status = "removed"
	case "retained":
		r := m.row(f)
		r.status, r.reason = "retained", f[2]
	}
}

func (m *pruneView) Update(message tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := message.(type) {
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
	case pruneEvent:
		m.updateEvent(msg)
	case pruneApplied:
		for _, key := range m.order {
			r := m.rows[key]
			// The engine's removed event carries repository identity. The
			// path-only receipt confirms it, but must not mark a second
			// registration at the same path removed.
			if r.status == "removed" {
				if !contains(msg.removed, key.path) {
					r.status, r.reason = "not completed", "removal receipt missing"
				}
			} else if removalAction(r.action) && r.status != "retained" {
				r.status, r.reason = "retained", "not removed after revalidation"
			}
		}
	case pruneFinished:
		for _, row := range m.rows {
			if row.status == "pending" || row.status == "metadata ready" || row.status == "checking" || row.status == "rechecking" {
				row.status = "not completed"
			}
		}

		m.finished, m.status = true, msg.status
		if msg.err != nil {
			m.lastError = msg.err.Error()
		}

		if msg.status != 0 || msg.err != nil {
			m.phase = "Finished with errors"
		} else {
			m.phase = "Complete"
		}
		// Inline Bubble Tea owns the last screenful. Commit overflow once
		// above it so a large final report remains available in scrollback.
		lines := strings.Split(m.render(), "\n")

		keep := max(1, m.height-1)
		if len(lines) > keep {
			cut := len(lines) - keep
			m.finalTail = strings.Join(lines[cut:], "\n")

			return m, tea.Sequence(tea.Println(strings.Join(lines[:cut], "\n")), tea.Quit)
		}

		return m, tea.Quit
	}

	return m, nil
}

// Keep each row's decision on one line, followed by its full-width metadata.
// A long path must never consume an entire narrow DETAILS column.
func (m *pruneView) table() (string, []string) {
	width := max(1, m.width-1)
	columns := []string{"WORKTREE", "STATUS", "DISK USAGE", "REASON"}
	minimum := []int{max(18, width/4), 15, 10, 0}
	minimum[3] = width - 6 - minimum[0] - minimum[1] - minimum[2]

	if minimum[3] < 12 {
		columns = []string{"WORKTREE", "STATUS"}
		minimum = []int{max(1, width-17), 15}
	}

	table := collection.StaticTable{}
	for i, label := range columns {
		table.Columns = append(table.Columns, collection.TableColumn{Title: label, Min: minimum[i]})
	}

	header := ""
	blocks := make([]string, 0, len(m.order))

	for _, key := range m.order {
		r := m.rows[key]
		reason := text.Inline(r.reason)
		status := text.Inline(r.status)
		name := text.Inline(filepath.Base(r.key.path))
		values := []string{name, status, r.size, reason}
		detail := "path: " + r.key.path + " · repo: " + r.key.repository + " · base: " + r.base + " · HEAD: " + r.age + " · size age: " + r.freshness + " · Codex: " + r.session

		if r.push != "" && r.push != "-" {
			detail += " · WIP push: " + r.push
		}

		if len(columns) == 2 {
			detail = "size: " + r.size + " · reason: " + reason + " · " + detail
		} else {
			if ansi.StringWidth(reason) > minimum[3] {
				detail = "reason: " + reason + " · " + detail
			}

			if ansi.StringWidth(r.size) > minimum[2] {
				detail = "size: " + r.size + " · " + detail
			}
		}

		if ansi.StringWidth(status) > minimum[1] {
			detail = "status: " + status + " · " + detail
		}

		cells := make([]collection.TableCell, len(columns))
		for i := range cells {
			value := text.Inline(values[i])
			if value == "" {
				value = "-"
			}

			value = ansi.Truncate(value, minimum[i], "…")
			value += strings.Repeat(" ", max(0, minimum[i]-ansi.StringWidth(value)))

			style := m.palette.Text()

			if i == 1 {
				switch {
				case r.status == "removed":
					style = style.Foreground(m.palette.Success)
				case r.status == "not completed" || r.action == "error":
					style = style.Foreground(m.palette.Danger)
				case r.status == "pending" || r.status == "checking" || r.status == "metadata ready" || r.status == "rechecking":
					style = style.Foreground(m.palette.Info)
				case removalAction(r.action) && r.status != "retained":
					style = style.Foreground(m.palette.Success)
				default:
					style = style.Foreground(m.palette.Warning)
				}
			}

			cells[i] = collection.TableCell{Styled: style.Render(value)}
		}

		table.Rows = [][]collection.TableCell{cells}
		lines := strings.Split(table.View(width, m.palette), "\n")
		header = lines[0]

		// StaticTable stacks on very narrow terminals; keep that entire block.
		if table.Stacked(width, m.palette) {
			header = ""
		} else {
			lines = lines[1:]
		}

		metadata := ansi.Hardwrap(text.Inline(detail), max(1, width-2), true)
		blocks = append(blocks, strings.Join(lines, "\n")+"\n"+m.palette.Subtle().Render("  "+strings.ReplaceAll(metadata, "\n", "\n  ")))
	}

	if len(blocks) == 0 {
		header = "Discovering worktrees"
		if m.finished || len(m.summary) != 0 {
			header = "No worktrees"
		}
	}

	return header, blocks
}

func (m *pruneView) render() string {
	mode := "Dry-run (pass -y to remove)."
	if m.options.apply {
		mode = "Apply"
	}

	if m.options.force {
		mode += " · Force"
	}

	head := m.palette.Heading().Render("Stagehand / prune") + "\n" + mode + "\n" + text.Inline(m.phase)

	footer := fmt.Sprintf("%d worktree(s) discovered", len(m.order))
	if len(m.summary) == 6 {
		footer = fmt.Sprintf("Repositories checked: %s · Worktrees checked: %s", m.summary[0], m.summary[1])
		if m.summary[2] == "0" {
			footer += "\nNothing to remove."
		} else {
			kib, sizeErr := strconv.ParseInt(m.summary[3], 10, 64)
			if sizeErr != nil {
				footer += "\n" + m.summary[2] + " eligible · reclaimable size unknown"
			} else {
				footer += fmt.Sprintf("\n%s eligible · %.1f MiB reclaimable", m.summary[2], float64(kib)/1024)
			}

			if m.summary[4] != "0" {
				footer += " · " + m.summary[4] + " unknown sizes"
			}
		}
	}

	if m.options.apply && m.finished {
		removed := 0

		for _, row := range m.rows {
			if row.status == "removed" {
				removed++
			}
		}

		footer += fmt.Sprintf("\n%d worktree(s) removed.", removed)
	}

	if m.lastError != "" {
		footer += "\n" + text.Inline(m.lastError)
	}

	header, blocks := m.table()

	width := max(1, m.width-1)
	head = ansi.Hardwrap(head, width, true)
	footer = ansi.Hardwrap(footer, width, true)

	if !m.finished {
		// A viewport may omit complete rows, never half a row. Prefer the
		// most recently discovered rows while leaving room for the summary.
		budget := max(1, m.height-len(strings.Split(head, "\n"))-len(strings.Split(footer, "\n"))-4)
		used := 0
		first := len(blocks)

		for first > 0 {
			lines := strings.Count(blocks[first-1], "\n") + 1
			if used+lines > budget {
				break
			}

			first--
			used += lines
		}

		if first > 0 {
			header += fmt.Sprintf("\n… %d additional worktree(s) above …", first)
		}

		blocks = blocks[first:]
	}

	body := strings.Join(append([]string{header}, blocks...), "\n")

	if m.finished {
		for _, key := range m.order {
			if details := m.rows[key].conflict; details != "" {
				body += "\n" + text.Inline(key.path) + ": " + text.Inline(details)
			}
		}
	}

	result := head + "\n" + body + "\n" + footer
	if m.mono {
		return ansi.Strip(result)
	}

	return result
}

func (m *pruneView) View() tea.View {
	if m.finalTail != "" {
		return tea.NewView(m.finalTail)
	}

	return tea.NewView(m.render())
}

type prunePresentation struct {
	program     *tea.Program
	done        chan error
	diagnostics []byte
	log         []byte
	err         error
}

func startPrunePresentation(options pruneOptions) *prunePresentation {
	if options.machine || os.Getenv("TERM") == "" || os.Getenv("TERM") == "dumb" ||
		!term.IsTerminal(int(os.Stdout.Fd())) || !term.IsTerminal(int(os.Stderr.Fd())) {
		return nil
	}

	width, height, err := term.GetSize(int(os.Stdout.Fd()))
	if err != nil || width <= 0 || height <= 0 {
		return nil
	}

	_, mono := os.LookupEnv("NO_COLOR")
	program := tea.NewProgram(newPruneView(options, width, height, mono), tea.WithInput(nil), tea.WithOutput(os.Stdout), tea.WithoutSignalHandler(), tea.WithWindowSize(width, height))

	p := &prunePresentation{program: program, done: make(chan error, 1)}
	go func() { _, runErr := program.Run(); p.done <- runErr }()

	return p
}

func (p *prunePresentation) send(event pruneEvent) { p.program.Send(event) }

func (p *prunePresentation) finish(status int, err error) error {
	p.program.Send(pruneFinished{status, errors.Join(err, p.err)})
	renderErr := <-p.done
	_, logErr := os.Stdout.Write(p.log)
	_, diagnosticErr := os.Stderr.Write(p.diagnostics)

	return errors.Join(p.err, renderErr, logErr, diagnosticErr)
}
