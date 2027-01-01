-- UI fixture only: run the real Neovim composer, substituting the native transport
-- so screenshot capture does not send messages to an operator's live conversation.
vim.opt.runtimepath:prepend(assert(vim.env.COPYDESK_RUNTIME))
vim.opt.termguicolors = true
vim.opt.number = true
vim.opt.laststatus = 3
vim.opt.showmode = false
vim.opt.swapfile = false
vim.opt.statusline = "%!v:lua.CopydeskFixtureStatusline()"
vim.cmd.syntax("enable")
vim.cmd.filetype("on")
local colors = {
	Normal = { fg = "#D7DFD9", bg = "#0D1513" },
	NormalFloat = { fg = "#D7DFD9", bg = "#17231E" },
	FloatBorder = { fg = "#6B8575", bg = "#17231E" },
	FloatTitle = { fg = "#ACC8B7", bg = "#17231E", bold = true },
	FloatFooter = { fg = "#A3B1A7", bg = "#17231E" },
	Visual = { bg = "#26352D" },
	LineNr = { fg = "#6B8575" },
	Comment = { fg = "#9CAB9F", italic = true },
	Statement = { fg = "#95B5D3" },
	Identifier = { fg = "#8CC5CC" },
	String = { fg = "#B7CB91" },
	StatusLine = { fg = "#ACC8B7", bg = "#17231E" },
	NonText = { fg = "#3C4D44" },
	Directory = { fg = "#8CC5CC" },
	DiagnosticInfo = { fg = "#8CC5CC" },
	DiagnosticOk = { fg = "#A6CD82" },
	DiagnosticWarn = { fg = "#DDA783" },
	DiagnosticError = { fg = "#DF9A9A" },
	Title = { fg = "#ACC8B7", bold = true },
	Keyword = { fg = "#ACC8B7" },
	Function = { fg = "#8CC5CC" },
	Type = { fg = "#B7BDE3" },
	Boolean = { fg = "#C4B2D9" },
	Number = { fg = "#52B096" },
	Constant = { fg = "#6FA3DC" },
	["@markup.heading"] = { fg = "#ACC8B7", bold = true },
	["@markup.raw"] = { fg = "#B7CB91" },
	["@markup.link"] = { fg = "#95B5D3", underline = true },
	["@markup.link.url"] = { fg = "#A3B1A7" },
	["@markup.list"] = { fg = "#E8C88B" },
	["@markup.strong"] = { fg = "#D89DAE", bold = true },
}
for group, value in pairs(colors) do vim.api.nvim_set_hl(0, group, value) end
-- Exercise the real FZF-Lua Neovim preview window. Do not substitute an
-- ANSI command preview in restricted environments: that cannot prove syntax.
if vim.env.COPYDESK_FZF_LUA then
	assert(vim.env.COPYDESK_FZF_NO_RPC ~= "1", "Native preview smoke requires FZF-Lua RPC")
	vim.opt.runtimepath:prepend(vim.env.COPYDESK_FZF_LUA)
	local fzf = require("fzf-lua")
	fzf.setup({
		fzf_bin = vim.env.COPYDESK_FZF_BIN or "fzf",
		fzf_colors = true,
		winopts = { border = "single", height = 0.82, width = 0.92, treesitter = { enabled = false } },
		keymap = { builtin = { ["<S-down>"] = "preview-page-down" } },
	})
	-- Observe the actual native preview buffer after FZF-Lua attaches syntax.
	-- This is a test observer, not a replacement renderer.
	local original = fzf.fzf_exec
	fzf.fzf_exec = function(rows, opts)
		if type(opts.previewer) == "table" and opts.previewer._ctor then
			local ctor = opts.previewer._ctor
			opts.previewer._ctor = function()
				local renderer = ctor()
				local syntax = renderer.do_syntax
				function renderer:do_syntax(entry)
					syntax(self, entry)
					local buf = self.preview_bufnr
					if not buf or not vim.api.nvim_buf_is_valid(buf) then return end
					local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
					local highlighted = {}
					for row, line in ipairs(lines) do
						for _, token in ipairs({ "Acceptance criteria", "const enabled", "unsaved review note" }) do
							local col = line:find(token, 1, true)
							if col then
								local info = vim.inspect_pos(buf, row - 1, col - 1)
								highlighted[token] = #(info.syntax or {}) + #(info.treesitter or {}) > 0
							end
						end
					end
					vim.fn.writefile({ vim.json.encode({ lines = lines, filetype = vim.b[buf]._ft,
						title = entry.title, highlighted = highlighted }) }, vim.env.COPYDESK_CAPTURE_SUBMISSION .. ".preview")
				end
				return renderer
			end
		end
		return original(rows, opts)
	end
end
local conversation = require("copydesk_conversation")
_G.CopydeskStatus = function()
	local text = conversation.statusline()
	return text ~= "" and ("%#" .. conversation.statusline_color() .. "#" .. text:gsub("%%", "%%%%") .. "%*") or ""
end
_G.CopydeskFixtureStatusline = function()
	if vim.bo.filetype == "fzf" then return "%= %{%v:lua.CopydeskStatus()%} " end
	return " %f %m %= %{%v:lua.CopydeskStatus()%}  %{&filetype}  %l:%c "
end
-- Use the real Lualine component when its pinned runtime is present.
if vim.env.COPYDESK_LUALINE then
	vim.opt.runtimepath:prepend(vim.env.COPYDESK_LUALINE)
	local status = {
		a = { fg = "#0D1513", bg = "#ACC8B7", gui = "bold" },
		b = { fg = "#ACC8B7", bg = "#26352D" },
		c = { fg = "#D7DFD9", bg = "#17231E" },
	}
	require("lualine").setup({
		options = { globalstatus = true, theme = { normal = status, inactive = status },
			component_separators = "", section_separators = "" },
		sections = {
			lualine_a = { "mode" }, lualine_b = {},
			lualine_c = { { "filename", path = 1, cond = function() return vim.bo.filetype ~= "fzf" end } },
			lualine_x = { {
				function() return (conversation.statusline():gsub("%%", "%%%%")) end,
				color = conversation.statusline_color,
			} },
			lualine_y = {}, lualine_z = {},
		},
	})
end
local root = vim.uv.fs_realpath(vim.uv.cwd())
vim.g.copydesk_fixture_discovery = vim.env.COPYDESK_FIXTURE_AMBIGUOUS and "startup-ambiguous" or "startup"
local function target(provider, title, id, zellij)
	return { codex = true, session = { identity = { provider = provider, project = root, conversationId = id, generation = "fixture" },
		title = title, available = true, reason = "", zellij = zellij } }
end
conversation.codex_sessions = function(callback)
	local codex = target("codex", "Carrier rate changes", "codex-fixture")
	local indie = target("indie", "Shipping API review", "ship-a-001", { session = "shipping", pane = "4" })
	local other = target("indie", "Shipping API review", "ship-b-002", { session = "research", pane = "3" })
	local scenario = vim.g.copydesk_fixture_discovery
	if scenario == "startup" or scenario == "startup-ambiguous" then
		indie.session.identity.project = vim.fs.joinpath(root, "src")
		callback(scenario == "startup" and { indie } or { codex, indie })
	elseif scenario == "none" then callback({})
	elseif scenario == "single" then callback({ indie })
	elseif scenario == "other" then callback({ codex })
	else callback({ other, codex, indie }) end
end
conversation.codex_probe = function(_, callback) callback(true) end
local retained
local attempts = 0
conversation.codex_call = function(_, method, value, callback)
	if method == "SubmitMessages" then
		retained = vim.deepcopy(value.submission)
		attempts = attempts + 1
		vim.fn.writefile({ vim.json.encode(retained) }, assert(vim.env.COPYDESK_CAPTURE_SUBMISSION))
		vim.fn.writefile({ tostring(attempts) }, vim.env.COPYDESK_CAPTURE_SUBMISSION .. ".attempts")
		local text = retained.messages[1].text
		vim.defer_fn(function()
			if text == "Reject this message." then
				callback(nil, { code = "invalid_argument", message = "Fixture rejected the input" })
			elseif text == "Lose this receipt." then
				callback(nil, { code = "unavailable", message = "Fixture lost the receipt" })
			else
				callback({ receipt = { requestId = retained.requestId, target = retained.target,
					state = "SUBMISSION_STATE_QUEUED", reason = "", responseId = "" } })
			end
		end, 2000)
	else
		assert(retained)
		callback({ receipt = { requestId = retained.requestId, target = retained.target,
			state = "SUBMISSION_STATE_ANSWERED", reason = "", responseId = "fixture-response" } })
	end
end
require("copydesk").setup({})
if vim.env.COPYDESK_FIXTURE_AMBIGUOUS then
	vim.defer_fn(function()
		local expected = "Copydesk ○ Choose session"
		if vim.wait(1000, function() return conversation.statusline() == expected end) then
			vim.cmd("quit")
		else
			vim.api.nvim_err_writeln("Expected " .. expected .. ", got " .. conversation.statusline())
			vim.cmd("cquit")
		end
	end, 10)
end
