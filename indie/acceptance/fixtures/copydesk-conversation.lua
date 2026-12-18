-- UI fixture only: run the real Neovim composer, substituting the native transport
-- so screenshot capture does not send messages to an operator's live conversation.
vim.opt.runtimepath:prepend(assert(vim.env.COPYDESK_RUNTIME))
vim.opt.termguicolors = true
vim.opt.number = true
vim.opt.laststatus = 2
vim.opt.showmode = false
vim.opt.swapfile = false
vim.opt.statusline = " %f %m %= %{&filetype}  %l:%c "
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
}
for group, value in pairs(colors) do vim.api.nvim_set_hl(0, group, value) end
-- The optional FZF-Lua integration uses its actual window, process, and actions.
-- Restricted screenshot environments can replace only static input serialization:
-- no live RPC is needed for this picker, and fixture text is harmless.
if vim.env.COPYDESK_FZF_LUA then
	vim.opt.runtimepath:prepend(vim.env.COPYDESK_FZF_LUA)
	if vim.env.COPYDESK_FZF_NO_RPC == "1" then
		vim.g.fzf_lua_server = "copydesk-fixture-no-rpc"
		local shell = require("fzf-lua.shell")
		local original = shell.stringify_mt
		shell.stringify_mt = function(contents, opts)
			if type(contents) == "table" then
				local escaped = vim.tbl_map(vim.fn.shellescape, contents)
				return "printf '%s\\n' " .. table.concat(escaped, " ")
			end
			return original(contents, opts)
		end
	end
	require("fzf-lua").setup({
		fzf_bin = vim.env.COPYDESK_FZF_BIN or "fzf",
		fzf_colors = true,
		winopts = { border = "single", height = 0.48, width = 0.92, treesitter = { enabled = false } },
	})
end
require("copydesk").setup({})
local conversation = require("copydesk_conversation")
local root = vim.uv.fs_realpath(vim.uv.cwd())
local function target(provider, title, id)
	return { codex = true, session = { identity = { provider = provider, project = root, conversationId = id, generation = "fixture" },
		title = title, available = true, reason = "" } }
end
conversation.codex_sessions = function(callback)
	callback({ target("indie", "Shipping API review", "indie-fixture"), target("codex", "Carrier rate changes", "codex-fixture") })
end
local retained
conversation.codex_call = function(_, method, value, callback)
	if method == "SubmitMessages" then
		retained = vim.deepcopy(value.submission)
		vim.fn.writefile({ vim.json.encode(retained) }, assert(vim.env.COPYDESK_CAPTURE_SUBMISSION))
	end
	assert(retained)
	callback({ receipt = { requestId = retained.requestId, target = retained.target,
		state = method == "SubmitMessages" and "SUBMISSION_STATE_QUEUED" or "SUBMISSION_STATE_ANSWERED",
		reason = "", responseId = method == "SubmitMessages" and "" or "fixture-response" } })
end
