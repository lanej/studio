-- Conversation messages are independent of the host-owned document buffers.
local M = {}
local uv, api = vim.uv, vim.api
local http = require("copydesk_http")
local prompt = require("copydesk_prompt")
local wire = require("copydesk_wire")
local state = { target = nil, draft = {}, references = {}, receipts = {}, history = {}, serial = 0 }
local service = "conversation.v1.ConversationService"

local function refresh_status()
	vim.schedule(function()
		local lualine = package.loaded["lualine"]
		if type(lualine) == "table" and type(lualine.refresh) == "function" then
			pcall(lualine.refresh, { place = { "statusline" } })
		end
		vim.cmd.redrawstatus()
	end)
end

local function notify(value, level, display)
	level = level or vim.log.levels.INFO
	table.insert(state.history, { time = os.date("%H:%M:%S"), text = value, level = level })
	if #state.history > 100 then table.remove(state.history, 1) end
	vim.notify("Copydesk: " .. (display or value), level)
	refresh_status()
end

-- Human-readable destination context, independent of the routing identity.
local function safe_text(value)
	return vim.fn.strtrans(value or "")
end

-- One provider mark for every destination surface; the underlying provider
-- name remains part of the native routing identity.
local function provider_mark(provider)
	if provider == "indie" then return "✦", "Title" end
	if provider == "codex" then return "", "Type" end
	return "◇ " .. safe_text(provider), "Identifier"
end

local function session_title(session)
	return session.title ~= "" and safe_text(session.title) or "Untitled"
end

local function zellij_label(target)
	local zellij = target.session.zellij
	if not zellij or zellij.session == "" then return nil end
	return safe_text(zellij.session) .. (zellij.pane ~= "" and ":" .. safe_text(zellij.pane) or "")
end

local function fit(text, width)
	if vim.fn.strdisplaywidth(text) <= width then return text end
	local result = vim.fn.strcharpart(text, 0, width - 1)
	while vim.fn.strdisplaywidth(result) > width - 1 do
		result = vim.fn.strcharpart(result, 0, vim.fn.strchars(result) - 1)
	end
	return result .. "…"
end

local function destination(target)
	local session = target.session
	local identity = session.identity
	local title = session_title(session)
	local context = zellij_label(target) or safe_text(identity.conversationId:sub(1, 8))
	return provider_mark(identity.provider) .. " " .. fit(title, 32) .. " · " .. fit(context, 24)
end

local function addressed(value, target)
	return target and (value .. " → " .. destination(target)) or value
end

local function count_label(count)
	return count .. (count == 1 and " message" or " messages")
end

local function pending_label()
	return count_label(#state.draft) .. " pending"
end

local function notify_pending()
	if #state.draft == 0 then state.rejected = false end
	notify(addressed(pending_label(), state.target))
end

-- Two rails: native admission and the observed answer. A moving cell is
-- indeterminate, not a fabricated percentage; a queued receipt is not an answer.
local rail_width = 4 -- Fixed display-cell cap, independent of batch size.

local function delivery_activity(record)
	-- Keep the segmented bar; on ambiguous-width terminals fall back to
	-- single-width cells rather than expanding the rail.
	local filled, blank = "▰", "▱"
	if vim.fn.strdisplaywidth(filled) ~= 1 or vim.fn.strdisplaywidth(blank) ~= 1 then
		filled, blank = "#", "."
	end
	local empty, full = blank:rep(rail_width), filled:rep(rail_width)
	local function frame(index)
		return blank:rep(index - 1) .. filled .. blank:rep(rail_width - index)
	end
	local status = record.receipt and record.receipt.state
	local admission, answer = empty, empty
	if record.in_flight then
		local index = math.floor((uv.hrtime() - record.started) / 125000000) % rail_width + 1
		admission = frame(index)
	elseif status == "SUBMISSION_STATE_QUEUED" then
		admission = full
	elseif status == "SUBMISSION_STATE_AWAITING" then
		admission, answer = full, frame(2)
	elseif status == "SUBMISSION_STATE_ANSWERED" then
		admission, answer = full, full
	elseif status == "SUBMISSION_STATE_REJECTED" then
		admission = "!" .. blank:rep(rail_width - 1)
	elseif status == "SUBMISSION_STATE_UNCERTAIN" then
		admission = "?" .. blank:rep(rail_width - 1)
	end
	return "↑ " .. admission .. "  ↓ " .. answer
end

function M.statusline()
	local pending = state.pending_draft
	local target = pending and pending.target or state.target
	if not target then
		return state.discovery and "Copydesk ◌ Connecting" or ("Copydesk ○ " .. (state.connection_hint or "Disconnected"))
	end
	local label = "Copydesk " .. (state.reachable and "● " or "○ Offline · ") .. destination(target)
	local activity = pending or state.activity
	if pending and not pending.in_flight then
		return label .. " · " .. #state.draft .. " unconfirmed · " .. delivery_activity(pending)
	end
	if activity and activity.target == target and activity.in_flight then
		return label .. " · " .. delivery_activity(activity)
	end
	if #state.draft > 0 then
		return label .. " · " .. #state.draft .. " pending" .. (state.rejected and " · rejected" or "")
	end
	if activity and activity.target == target then return label .. " · " .. delivery_activity(activity) end
	return label
end

function M.statusline_color()
	if state.pending_draft then
		return state.pending_draft.in_flight and "DiagnosticInfo" or "DiagnosticWarn"
	end
	if #state.draft > 0 then return state.rejected and "DiagnosticError" or "DiagnosticInfo" end
	local receipt = state.activity and state.activity.target == state.target and state.activity.receipt
	if receipt and receipt.state == "SUBMISSION_STATE_UNCERTAIN" then return "DiagnosticWarn" end
	if state.rejected or (receipt and receipt.state == "SUBMISSION_STATE_REJECTED") then return "DiagnosticError" end
	if state.reachable then return "DiagnosticOk" end
	return state.target and "DiagnosticWarn" or "DiagnosticInfo"
end

function M.log()
	if #state.history == 0 then notify("No activity"); return end
	local lines = {}
	for _, entry in ipairs(state.history) do
		local group = entry.level == vim.log.levels.ERROR and "DiagnosticError"
			or entry.level == vim.log.levels.WARN and "DiagnosticWarn" or "Normal"
		table.insert(lines, { entry.time .. "  ", "Comment" })
		table.insert(lines, { entry.text .. "\n", group })
	end
	api.nvim_echo(lines, false, {})
end

local function mutable()
	if state.pending_draft then
		notify("Reconcile the pending submission through :CopydeskReceipts", vim.log.levels.WARN)
		return false
	end
	if state.editor then
		notify("Save or close the message edit buffer first", vim.log.levels.WARN)
		return false
	end
	return true
end

-- Suitable for a statusline component as well as Neovim/Noice notifications.
function M.pending_count()
	return #state.draft
end

local function private(path, kind)
	local stat = uv.fs_lstat(path)
	return stat and stat.type == kind and stat.uid == uv.getuid() and bit.band(stat.mode, 63) == 0
end

local function directory()
	return vim.fs.joinpath(uv.os_tmpdir(), "copydesk-" .. uv.getuid())
end

local function call(target, method, request, callback, attachment)
	if target.codex then
		return M.codex_call(target, method, request, callback)
	end
	if not private(target.socketPath, "socket") or not private(vim.fs.dirname(target.socketPath), "directory") then
		callback(nil, { code = "uncertain", message = "The selected private conversation endpoint is unavailable" })
		return
	end
	http.call(target, method, request, callback, service, attachment)
end


local function current_root()
	local path = api.nvim_buf_get_name(0)
	local root = vim.fs.root(path ~= "" and path or uv.cwd(), ".git")
	return uv.fs_realpath(root or uv.cwd())
end

local function in_checkout(target, root)
	local project = target.session.identity.project
	return root ~= nil and uv.fs_realpath(vim.fs.root(project, ".git") or project) == root
end

local function in_zellij(target)
	local session = vim.env.ZELLIJ_SESSION_NAME
	return session and session ~= "" and target.session.zellij and target.session.zellij.session == session
end

local function check_connection(target)
	local function observed(reachable)
		if state.target ~= target then return end
		if state.reachable ~= reachable then
			state.reachable = reachable
			refresh_status()
		end
		vim.defer_fn(function()
			if state.target == target then check_connection(target) end
		end, 5000)
	end
	if target.codex then
		M.codex_probe(target, observed)
	else
		local identity = target.session.identity
		call(target, "GetSession", {}, function(value)
			local session = value and value.session
			observed(session ~= nil and session.available and vim.deep_equal(session.identity, identity))
		end, identity.generation)
	end
end

local function select_target(target, on_connected, automatic)
	if not target or not mutable() then return end
	if state.target and (#state.draft > 0 or #state.references > 0) and
		not vim.deep_equal(state.target.session.identity, target.session.identity) then
		notify("Draft belongs to " .. destination(state.target) .. "; send or discard it before switching", vim.log.levels.WARN)
		return
	end
	state.target, state.reachable, state.connection_hint = target, true, nil
	check_connection(target)
	if automatic then refresh_status() else notify("Connected to " .. destination(target)) end
	if on_connected then on_connected(target) end
end

local function choose_session(targets, root, on_connected)
	if #targets == 0 then
		notify("No reachable agent conversations", vim.log.levels.WARN)
		return
	end
	local function matches_checkout(target) return in_checkout(target, root) end
	local function score(target)
		-- The checkout takes precedence; the current Zellij session breaks ties.
		return (matches_checkout(target) and 2 or 0) + (in_zellij(target) and 1 or 0)
	end
	-- Use the existing Studio/terminal glyphs and semantic Neovim highlights.
	local preview = require("copydesk_preview")
	local function provider_label(target, paint)
		local icon, group = provider_mark(target.session.identity.provider)
		return paint(group, icon)
	end
	local function row_label(target, paint)
		local session, identity = target.session, target.session.identity
		local terminal = zellij_label(target)
		return provider_label(target, paint) .. " " .. session_title(session)
			.. "  " .. paint("Comment", identity.conversationId:sub(1, 8))
			.. "  " .. paint(matches_checkout(target) and "Directory" or "Comment", " " .. (identity.project == root and "." or vim.fs.basename(identity.project)))
			.. (terminal and ("  " .. paint(in_zellij(target) and "DiagnosticInfo" or "Comment", " " .. terminal)) or "")
	end
	local function plain(_, value) return safe_text(value) end
	local function sort_key(target)
		local session, identity = target.session, target.session.identity
		return identity.provider .. "\t" .. session.title .. "\t" .. identity.conversationId
	end
	table.sort(targets, function(a, b)
		local aa, bb = score(a), score(b)
		if aa ~= bb then return aa > bb end
		return sort_key(a) < sort_key(b)
	end)
	local function select(target)
		select_target(target, on_connected, false)
	end
	-- With a single eligible conversation, selection is unambiguous. Use the
	-- very same draft/receipt guard as the explicit selector.
	if #targets == 1 then select(targets[1]); return end
	local ok, fzf = pcall(require, "fzf-lua")
	if ok and type(fzf.fzf_exec) == "function" then
		local entries = {}
		for index, target in ipairs(targets) do
			local current = state.target and vim.deep_equal(state.target.session.identity, target.session.identity)
			local marker = current and preview.label("DiagnosticOk", "● ") or "  "
			table.insert(entries, index .. "\t" .. marker .. row_label(target, preview.label))
		end
		-- fzf may strip ANSI sequences when returning rows. Resolve the immutable
		-- numeric field instead of comparing the rendered presentation string.
		local function selected_target(selected)
			local index = selected and selected[1] and selected[1]:match("^(%d+)\t")
			return index and targets[tonumber(index)] or nil
		end
		fzf.fzf_exec(entries, {
			prompt = "Session❯ ",
			winopts = {
				height = math.min(math.max(8, math.floor(vim.o.lines * 0.82)), math.max(12, #entries + 12)),
				preview = { layout = "flex", vertical = "down:50%", horizontal = "right:50%",
					flip_columns = 160, wrap = true, hidden = false, border = "border-line" },
			},
			previewer = false,
			preview = { type = "data", fn = function(selected)
				local item = selected_target(selected)
				if not item then return {} end
				local session, identity = item.session, item.session.identity
				local lines = {
					provider_label(item, preview.label) .. " " .. preview.label("Title", session_title(session)),
					preview.label("Comment", identity.conversationId),
					"",
					preview.label(matches_checkout(item) and "Directory" or "Comment", " " .. identity.project)
						.. (matches_checkout(item) and "  (current checkout)" or ""),
				}
				local terminal = zellij_label(item)
				if terminal then
					table.insert(lines, preview.label(in_zellij(item) and "DiagnosticInfo" or "Comment", " Zellij  " .. terminal)
						.. (in_zellij(item) and "  (current session)" or ""))
				end
				if session.reason ~= "" then
					table.insert(lines, "")
					table.insert(lines, preview.label("Comment", session.reason))
				end
				return lines
			end },
			fzf_colors = {
				true,
				["bg+"] = { "bg", "FzfLuaFzfNormal" },
				["fg+"] = { "fg", "FzfLuaFzfNormal", "regular" },
				["hl+"] = { "fg", "FzfLuaFzfMatch", "regular" },
			},
			no_resume = true,
			fzf_opts = { ["--ansi"] = true, ["--no-sort"] = true, ["--no-multi"] = true, ["--select-1"] = false,
				["--exit-0"] = false, ["--delimiter"] = "\t", ["--with-nth"] = "2.." },
			headers = false,
			actions = { ["enter"] = function(selected)
				local target = selected_target(selected)
				vim.schedule(function() select(target) end)
			end },
		})
		return
	end
	vim.ui.select(targets, {
		prompt = "Session",
		format_item = function(target) return row_label(target, plain) .. " · " .. safe_text(target.session.identity.project) end,
	}, select)
end

local function discover(automatic, on_connected)
	if not mutable() then return end
	if state.discovery and not state.discovery.automatic then notify("Discovering conversations"); return end
	local discovery = { automatic = automatic }
	state.discovery = discovery
	state.connection_hint = nil
	refresh_status()
	local checkout, root = current_root(), directory()
	local targets, paths = {}, {}
	if private(root, "directory") then
		for name, kind in vim.fs.dir(root) do
			local path = vim.fs.joinpath(root, name)
			if kind == "socket" and private(path, "socket") then
				table.insert(paths, path)
			end
		end
	end
	local pending = #paths + 1
	local function finished()
		pending = pending - 1
		if pending == 0 and state.discovery == discovery then
			state.discovery = nil
			refresh_status()
			if not automatic then
				choose_session(targets, checkout, on_connected)
				return
			end
			if current_root() ~= checkout then return end
			local local_targets = vim.tbl_filter(function(target)
				return in_checkout(target, checkout)
			end, targets)
			local same_terminal = vim.tbl_filter(in_zellij, local_targets)
			local preferred = #same_terminal > 0 and same_terminal or local_targets
			if #preferred == 1 then
				select_target(preferred[1], nil, true)
			elseif #preferred > 1 then
				state.connection_hint = "Choose session"
			end
		end
	end
	for _, path in ipairs(paths) do
		local target = { socketPath = path }
		call(target, "GetSession", {}, function(value)
			if value and value.session.available then
				target.session = value.session
				table.insert(targets, target)
			end
			finished()
		end)
	end
	M.codex_sessions(function(items)
		vim.list_extend(targets, items)
		finished()
	end, automatic)
end

function M.connect(on_connected)
	state.startup_cancelled = true
	discover(false, type(on_connected) == "function" and on_connected or nil)
end

local function connected()
	if not state.target then
		notify("Choose a destination with :CopydeskSession", vim.log.levels.WARN)
	end
	return state.target
end

function M.disconnect()
	if #state.draft > 0 or #state.references > 0 then
		notify("Send or discard the draft before disconnecting", vim.log.levels.WARN)
		return
	end
	state.discovery = nil
	state.target = nil
	state.startup_cancelled, state.reachable, state.connection_hint = true, false, nil
	state.activity = nil
	notify("Disconnected")
end

-- Discover lazily on a first message/reference; never apply a saved line range
-- to a different buffer or revision after an asynchronous selector.
local function with_session(action)
	if not mutable() then return end
	if state.target then action(state.target); return end
	local buffer = api.nvim_get_current_buf()
	local tick, path = api.nvim_buf_get_changedtick(buffer), api.nvim_buf_get_name(buffer)
	M.connect(function(target)
		if api.nvim_get_current_buf() ~= buffer or not api.nvim_buf_is_valid(buffer)
			or api.nvim_buf_get_changedtick(buffer) ~= tick or api.nvim_buf_get_name(buffer) ~= path then
			notify("Source changed while choosing a session; retry the message", vim.log.levels.WARN)
			return
		end
		action(target)
	end)
end

local function reference(target, first, last)
	local buffer = api.nvim_get_current_buf()
	local path = api.nvim_buf_get_name(buffer)
	assert(vim.bo[buffer].buftype == "" and path ~= "", "Select a named, ordinary file buffer")
	local root = target.session.identity.project
	local canonical = uv.fs_realpath(path)
	if not canonical then
		local parent = uv.fs_realpath(vim.fs.dirname(path))
		assert(parent, "Reference needs an existing parent directory")
		canonical = vim.fs.joinpath(parent, vim.fs.basename(path))
	end
	assert(canonical:sub(1, #root + 1) == root .. "/", "Buffer is outside the target checkout")
	local selected = table.concat(api.nvim_buf_get_lines(buffer, first and first - 1 or 0, last or -1, false), "\n")
	return {
		path = canonical:sub(#root + 2),
		range = first and { startLine = first, endLine = last } or nil,
		capturedText = selected,
		digest = vim.fn.sha256(selected),
		dirty = vim.bo[buffer].modified,
	}, buffer
end

function M.add_reference(first, last)
	with_session(function(target)
		local ok, ref = pcall(reference, target, first, last)
		if not ok then notify(tostring(ref), vim.log.levels.WARN); return end
		table.insert(state.references, ref)
		notify(addressed("Reference added: " .. ref.path .. (ref.range and ":" .. ref.range.startLine .. "-" .. ref.range.endLine or ""), target))
	end)
end

local function request_id()
	state.serial = state.serial + 1
	return vim.fn.sha256(tostring(uv.hrtime()) .. ":" .. vim.fn.getpid() .. ":" .. state.serial)
end

local function receipt_text(record)
	local receipt = record.receipt
	local status = receipt and receipt.state:gsub("SUBMISSION_STATE_", ""):lower() or "uncertain"
	return status .. (receipt and receipt.reason ~= "" and (": " .. receipt.reason) or "")
end

local function submit(target, messages, from_draft)
	local request = { target = vim.deepcopy(target.session.identity), requestId = request_id(), messages = vim.deepcopy(messages) }
	local valid, failure = pcall(wire.encode, "SubmitMessagesRequest", { submission = request })
	if not valid then notify(tostring(failure), vim.log.levels.ERROR); return end
	if #failure > 1024 * 1024 then notify("Submission exceeds 1 MiB", vim.log.levels.ERROR); return end
	local record = { target = target, request = request, in_flight = true, from_draft = from_draft, started = uv.hrtime() }
	state.receipts[request.requestId] = record
	state.activity = record
	if from_draft then state.pending_draft = record end
	state.rejected = false
	notify(addressed("Sending " .. count_label(#messages), target), nil,
		destination(target) .. " · " .. delivery_activity(record))
	local progress = vim.fn.timer_start(125, refresh_status, { ["repeat"] = -1 })
	local function acknowledge(value, err)
		vim.fn.timer_stop(progress)
		record.in_flight = false
		if value and value.receipt and value.receipt.requestId == request.requestId and vim.deep_equal(value.receipt.target, request.target) then
			record.receipt = value.receipt
		else
			record.error = err and err.message or "Receipt identity mismatch"
			-- Only a confirmed pre-effect error is safe to retry via a fresh draft.
			local rejected = err and (err.code == "invalid_argument" or err.code == "failed_precondition"
				or err.code == "unauthenticated" or err.code == "resource_exhausted" or err.code == "already_exists")
			record.receipt = { state = rejected and "SUBMISSION_STATE_REJECTED" or "SUBMISSION_STATE_UNCERTAIN", reason = record.error }
		end
		if state.pending_draft == record and record.receipt.state ~= "SUBMISSION_STATE_UNCERTAIN" then
			state.pending_draft = nil
			if record.receipt.state ~= "SUBMISSION_STATE_REJECTED" then
				state.draft = {}
			else
				state.rejected = true
			end
		end
		local status = record.receipt.state
		local level = status == "SUBMISSION_STATE_REJECTED" and vim.log.levels.ERROR
			or status == "SUBMISSION_STATE_UNCERTAIN" and vim.log.levels.WARN or vim.log.levels.INFO
		local display = destination(record.target) .. " · " .. delivery_activity(record)
		if level ~= vim.log.levels.INFO then display = display .. " · " .. receipt_text(record) end
		notify(addressed("Submission " .. receipt_text(record), record.target), level, display)
	end
	record.acknowledge = acknowledge
	local ok, failure = pcall(call, target, "SubmitMessages", { submission = request }, acknowledge)
	if not ok and record.in_flight then acknowledge(nil, { code = "uncertain", message = tostring(failure) }) end
end

local function compose(batch, first, last, text)
	if not state.target then
		with_session(function() compose(batch, first, last, text) end)
		return
	end
	local target = state.target
	if not mutable() then return end
	if not batch and #state.draft > 0 then
		notify("Send or discard the existing batch first", vim.log.levels.WARN)
		return
	end
	local refs, buffer = vim.deepcopy(state.references), api.nvim_get_current_buf()
	if first then
		local ok, ref = pcall(reference, target, first, last)
		if not ok then notify(tostring(ref), vim.log.levels.WARN); return end
		table.insert(refs, ref)
	end
	local function accept(value)
		if not value or value:match("^%s*$") then return end
		if state.target ~= target then notify("The target changed; message not sent", vim.log.levels.WARN); return end
		if not mutable() then return end
		local message = { text = value, references = refs }
		state.references = {}
		if batch then
			table.insert(state.draft, message)
			notify_pending()
		else
			-- Retain an immediate message as a draft until the receipt establishes admission.
			state.draft = { message }
			submit(target, state.draft, true)
		end
	end
	if text and text ~= "" then
		accept(text)
	elseif first then
		prompt.open(buffer, first, last, accept, " → " .. destination(target) .. " ")
	else
		vim.ui.input({ prompt = (batch and "Queue to " or "Send to ") .. destination(target) .. ": " }, accept)
	end
end

function M.send(first, last, text) compose(false, first, last, text) end
function M.queue(first, last, text) compose(true, first, last, text) end

local function ref_label(ref)
	local range = ref.range and (":" .. ref.range.startLine .. "-" .. ref.range.endLine) or ""
	local path = ref.path
	local buffer = vim.fn.bufnr(state.target.session.identity.project .. "/" .. path)
	local stale = false
	if buffer > 0 and api.nvim_buf_is_loaded(buffer) then
		local lines = api.nvim_buf_get_lines(buffer, ref.range and ref.range.startLine - 1 or 0, ref.range and ref.range.endLine or -1, false)
		stale = vim.fn.sha256(table.concat(lines, "\n")) ~= ref.digest
	end
	return path .. range .. (ref.dirty and " [unsaved]" or "") .. (stale and " [changed since capture]" or "")
end

local function draft_index(item)
	for index, message in ipairs(state.draft) do
		if message == item then return index end
	end
end

function M.send_all()
	local target = connected()
	if not target or not mutable() then return end
	if #state.draft == 0 then notify("No pending messages"); return end
	submit(target, state.draft, true)
end

-- A real edit buffer: :write saves only the message text into the local queue.
-- References remain immutable, and no host input is issued by writing.
local function edit_message(item)
	if not mutable() or not draft_index(item) then return end
	local target = state.target
	local buffer = api.nvim_create_buf(false, true)
	state.editor = buffer
	api.nvim_buf_set_name(buffer, "copydesk://pending-message/" .. tostring(draft_index(item)))
	vim.bo[buffer].buftype = "acwrite"
	vim.bo[buffer].bufhidden = "wipe"
	vim.bo[buffer].swapfile = false
	vim.bo[buffer].undofile = false
	api.nvim_buf_set_lines(buffer, 0, -1, false, vim.split(item.text, "\n", { plain = true }))
	vim.bo[buffer].filetype = "markdown"
	vim.bo[buffer].modified = false
	api.nvim_create_autocmd("BufWriteCmd", {
		buffer = buffer,
		callback = function()
			if state.target ~= target or not draft_index(item) or state.pending_draft then
				error("The pending message is no longer editable")
			end
			local text = table.concat(api.nvim_buf_get_lines(buffer, 0, -1, false), "\n")
			if not text:match("%S") then error("A pending message cannot be empty") end
			item.text = text
			vim.bo[buffer].modified = false
			notify_pending()
		end,
	})
	api.nvim_create_autocmd("BufWipeout", {
		buffer = buffer,
		once = true,
		callback = function()
			if state.editor == buffer then state.editor = nil end
		end,
	})
	vim.cmd("belowright split")
	api.nvim_win_set_buf(0, buffer)
end

-- Keep the selector summary and the native scratch preview complementary.
-- A short message is already readable in the list; show its context only.
local function message_preview(item, show_body)
	local preview = require("copydesk_preview")
	if not show_body and #item.references == 1 then
		local ref = item.references[1]
		return { content = vim.split(ref.capturedText, "\n", { plain = true }),
			filetype = preview.filetype(ref.path) or "text", title = safe_text(ref_label(ref)) }
	end
	local lines = show_body and vim.split(item.text, "\n", { plain = true }) or {}
	-- Close an unclosed Markdown fence before adding references, so pasted
	-- code cannot accidentally consume the separately captured context.
	local fence, languages = preview.fences(show_body and lines or {})
	if fence and #item.references > 0 then table.insert(lines, fence) end
	for _, ref in ipairs(item.references) do
		if #lines > 0 then table.insert(lines, "") end
		table.insert(lines, safe_text(ref_label(ref)))
		local ft = preview.filetype(ref.path) or ""
		if ft ~= "" then languages[ft] = ft end
		local marker = "```"
		for run in ref.capturedText:gmatch("`+") do
			if #run >= #marker then marker = ("`"):rep(#run + 1) end
		end
		table.insert(lines, marker .. ft)
		for _, line in ipairs(vim.split(ref.capturedText, "\n", { plain = true })) do
			table.insert(lines, line)
		end
		table.insert(lines, marker)
	end
	return { content = lines, filetype = "markdown", languages = languages }
end

local function delete_message(item)
	if not mutable() then return false end
	local index = draft_index(item)
	if not index then return false end
	table.remove(state.draft, index)
	notify_pending()
	return true
end

function M.pending()
	local target = connected()
	if not target or not mutable() then return end
	if #state.draft == 0 then notify("No pending messages"); return end

	local entries, items, rendered, max_preview_lines = {}, {}, {}, 0
	local summary_width = math.min(56, math.max(12, math.floor(vim.o.columns * (vim.o.columns > 180 and 0.33 or 0.75))))
	local preview_cols = math.max(15, math.floor(vim.o.columns * (vim.o.columns > 180 and 0.45 or 0.8)))
	local function wrapped_lines(text)
		local count = 0
		for _, line in ipairs(vim.split(text, "\n", { plain = true })) do
			count = count + math.max(1, math.ceil(vim.fn.strdisplaywidth(line) / preview_cols))
		end
		return count
	end
	for index, item in ipairs(state.draft) do
		local first_line = item.text:match("^[^\r\n]*") or ""
		local summary = fit(safe_text(first_line), summary_width)
		local show_body = first_line ~= item.text or summary ~= safe_text(first_line)
		local entry = index .. "\t" .. summary
		table.insert(entries, entry)
		items[entry] = item
		local rendered_entry = message_preview(item, show_body)
		rendered[entry] = rendered_entry
		local lines = wrapped_lines(table.concat(rendered_entry.content, "\n"))
		if #rendered_entry.content > 0 then max_preview_lines = math.max(max_preview_lines, lines) end
	end

	local function selected_item(selected)
		if state.target ~= target or not selected then return nil end
		return items[selected[1]]
	end
	local ok, fzf = pcall(require, "fzf-lua")
	if ok and type(fzf.fzf_exec) == "function" then
		fzf.fzf_exec(entries, {
			prompt = "Pending❯ ",
			winopts = {
				title = " " .. fit(destination(target), math.max(16, math.floor(vim.o.columns * 0.8))) .. " ",
				title_pos = "center",
				height = math.min(math.max(8, math.floor(vim.o.lines * 0.82)),
					math.max(12, #entries + max_preview_lines + 6)),
				preview = { layout = "flex", vertical = max_preview_lines > 12 and #entries <= 4 and "down:75%" or "down:60%",
					horizontal = "right:55%",
					flip_columns = 180, wrap = true, hidden = max_preview_lines == 0, border = "border-line" },
			},
			previewer = {
				_ctor = function()
					local native = require("fzf-lua.previewer.builtin").buffer_or_file
					local renderer = native:extend()
					function renderer:parse_entry(row)
						return rendered[row] and vim.deepcopy(rendered[row]) or { content = {}, filetype = "text" }
					end
					function renderer:do_syntax(entry)
						require("copydesk_preview").native_syntax(native, self, entry)
					end
					return renderer
				end,
				title = true,
				syntax = true,
				treesitter = { enabled = true },
				render_markdown = { enabled = false },
			},
			fzf_colors = {
				true,
				["bg+"] = { "bg", "FzfLuaFzfNormal" },
				["fg+"] = { "fg", "FzfLuaFzfNormal", "regular" },
				["hl+"] = { "fg", "FzfLuaFzfMatch", "regular" },
			},
			no_resume = true,
			fzf_opts = { ["--no-sort"] = true, ["--no-multi"] = true, ["--select-1"] = false,
				["--exit-0"] = false, ["--delimiter"] = "\t", ["--with-nth"] = "2.." },
			headers = false,
			actions = {
				["enter"] = function(selected)
					local item = selected_item(selected)
					if item then edit_message(item) end
				end,
				["ctrl-x"] = function(selected)
					local item = selected_item(selected)
					if item and delete_message(item) and #state.draft > 0 then
						vim.schedule(M.pending)
					end
				end,
				["ctrl-s"] = function()
					if state.target == target then M.send_all() end
				end,
			},
		})
		return
	end

	-- Standalone Copydesk remains usable with no picker plugin.
	vim.ui.select(entries, { prompt = destination(target) .. " · " .. pending_label(),
		format_item = function(entry) return entry:match("^%d+\t(.*)$") or entry end }, function(entry)
		local item = entry and selected_item({ entry })
		if not item then return end
		vim.ui.select({ "Edit", "Delete" }, { prompt = "Pending message" }, function(action)
			if action == "Edit" then edit_message(item)
			elseif action == "Delete" then delete_message(item) end
		end)
	end)
end

function M.discard()
	if state.editor then notify("Close the message edit buffer first", vim.log.levels.WARN); return end
	if state.pending_draft and state.pending_draft.in_flight then
		notify("Wait for the pending delivery receipt", vim.log.levels.WARN); return
	end
	local question = state.pending_draft and "Delivery is uncertain. Abandon this local draft without replaying it? The receipt is retained."
		or "Discard the Copydesk draft and references?"
	if vim.fn.confirm(question, "&Cancel\n&Discard", 1) == 2 then
		state.pending_draft = nil
		state.draft, state.references = {}, {}
		notify_pending()
	end
end

function M.receipts()
	local records = vim.tbl_values(state.receipts)
	vim.ui.select(records, { prompt = "Copydesk · Receipts", format_item = function(record)
		return record.request.requestId:sub(1, 8) .. " · " .. destination(record.target) .. " · " .. receipt_text(record) .. " · " .. record.request.messages[1].text
	end }, function(record)
		if not record or record.in_flight then return end
		call(record.target, "GetSubmission", record.target.codex and { submission = record.request } or { target = record.request.target, requestId = record.request.requestId }, function(value, err)
			if not value then notify(addressed((err and err.message or "Receipt unavailable") .. "; original submission retained", record.target), vim.log.levels.ERROR); return end
			record.acknowledge(value)
		end)
	end)
end

-- Native Codex RPC is handled by the small packaged Bun client, not by terminal input.
local codex_cli = vim.fs.joinpath(vim.fs.dirname(vim.fs.dirname(debug.getinfo(1, "S").source:sub(2))), "src", "codex-cli.ts")
local function codex(action, input, callback)
	if vim.fn.executable("bun") == 0 then
		callback(nil, { code = "uncertain", message = "Bun is unavailable for the native Codex client" })
		return
	end
	vim.system({ "bun", codex_cli, action }, { stdin = input, text = true, timeout = 12000 }, function(result)
		vim.schedule(function()
			local ok, value = pcall(vim.json.decode, result.stdout or "")
			if result.code == 0 and ok then callback(value)
			else callback(nil, { code = "uncertain", message = (result.stderr or "Codex endpoint unavailable"):gsub("%s+$", "") }) end
		end)
	end)
end
function M.codex_sessions(callback, quiet)
	local socket = vim.fs.joinpath(vim.env.CODEX_HOME or (uv.os_homedir() .. "/.codex"), "app-server-control", "app-server-control.sock")
	if not uv.fs_stat(socket) then callback({}); return end
	codex("list", nil, function(value, err)
		if err and not quiet then notify(provider_mark("codex") .. " Discovery: " .. err.message, vim.log.levels.WARN) end
		local targets = {}
		for _, session in ipairs(value or {}) do
			local valid, normalized = pcall(wire.validate, "SessionDescription", session)
			if valid and normalized.available then table.insert(targets, { codex = true, session = normalized }) end
		end
		callback(targets)
	end)
end
function M.codex_probe(target, callback)
	codex("probe", wire.encode("SessionIdentity", target.session.identity), function(value)
		callback(value == true)
	end)
end
function M.codex_call(_, method, request, callback)
	codex(method == "SubmitMessages" and "submit" or "receipt",
		wire.encode("ConversationSubmission", request.submission), function(value, err)
		if not value then callback(nil, err); return end
		local ok, normalized = pcall(wire.validate, method .. "Response", value)
		if ok then callback(normalized) else callback(nil, { code = "uncertain", message = "Invalid native Codex receipt" }) end
	end)
end

function M.setup(auto_connect)
	local function command(name, action) api.nvim_create_user_command("Copydesk" .. name, action, { force = true }) end
	command("Connect", M.connect)
	command("Session", M.connect)
	command("Disconnect", M.disconnect)
	command("Pending", M.pending)
	command("Draft", M.pending)
	command("SendAll", M.send_all)
	command("Discard", M.discard)
	command("Receipts", M.receipts)
	command("Log", M.log)
	for name, fn in pairs({ Send = M.send, Queue = M.queue, Reference = M.add_reference }) do
		api.nvim_create_user_command("Copydesk" .. name, function(opts)
			fn(opts.range > 0 and opts.line1 or nil, opts.range > 0 and opts.line2 or nil, opts.args)
		end, { range = true, nargs = name == "Reference" and 0 or "*", force = true })
	end
	if auto_connect and not state.startup_scheduled then
		state.startup_scheduled = true
		local function startup()
			vim.schedule(function()
				if not state.startup_cancelled then discover(true) end
			end)
		end
		if vim.v.vim_did_enter == 1 then startup()
		else api.nvim_create_autocmd("VimEnter", { once = true, callback = startup }) end
	end
end

return M
