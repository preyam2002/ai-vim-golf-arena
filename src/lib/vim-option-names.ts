// Option names for completing ":set" lines (CTRL-X CTRL-V). "!" marks an on/off option.
export const COMPLETION_OPTIONS = (
  "termcap ambiwidth !autochdir !autocomplete autocompletedelay " +
  "autocompletetimeout !autoindent !autoprint !autoread !autoshelldir " +
  "!autowrite !autowriteall background backspace !backup backupcopy backupdir " +
  "backupext backupskip !beautify belloff !binary !bomb breakat !breakindent " +
  "breakindentopt bufhidden !buflisted buftype casemap !cdhome cdpath cedit " +
  "charconvert chistory !cindent cinkeys cinoptions cinscopedecls cinwords " +
  "clipboard clipmethod cmdheight cmdwinheight colorcolumn columns comments " +
  "commentstring !compatible complete completefunc completefuzzycollect " +
  "completeitemalign completeopt completepopup completetimeout concealcursor " +
  "conceallevel !confirm !copyindent cpoptions cryptmethod cscopepathcomp " +
  "cscopeprg cscopequickfix !cscoperelative !cscopetag cscopetagorder " +
  "!cscopeverbose !cursorbind !cursorcolumn !cursorline cursorlineopt debug " +
  "define !delcombine dictionary !diff diffanchors diffexpr diffopt !digraph " +
  "directory display eadirection !edcompatible !emoji encoding !endoffile " +
  "!endofline !equalalways equalprg !errorbells errorfile errorformat " +
  "!esckeys eventignore eventignorewin !expandtab !exrc fileencoding " +
  "fileencodings fileformat fileformats !fileignorecase filetype fillchars " +
  "findfunc !fixendofline foldclose foldcolumn !foldenable foldexpr " +
  "foldignore foldlevel foldlevelstart foldmarker foldmethod foldminlines " +
  "foldnestmax foldopen foldtext formatexpr formatlistpat formatoptions " +
  "formatprg !fsync !gdefault grepformat grepprg guicursor helpfile " +
  "helpheight helplang !hidden highlight history !hlsearch !icon iconstring " +
  "!ignorecase imactivatefunc !imcmdline !imdisable iminsert imsearch " +
  "imstatusfunc include includeexpr !incsearch indentexpr indentkeys " +
  "!infercase !insertmode isexpand isfname isident iskeyword isprint " +
  "!joinspaces jumpoptions key keymodel keyprotocol keywordprg langmenu " +
  "laststatus !lazyredraw lhistory !linebreak lines !lisp lispoptions " +
  "lispwords !list listchars !loadplugins !magic makeef makeencoding makeprg " +
  "matchpairs matchtime maxcombine maxfuncdepth maxmapdepth maxmem " +
  "maxmempattern maxmemtot maxsearchcount menuitems messagesopt mkspellmem " +
  "!modeline !modelineexpr modelines !modifiable !modified !more mouse " +
  "mousemodel mousetime nrformats !number numberwidth omnifunc operatorfunc " +
  "osctimeoutlen packpath paragraphs !paste pastetoggle patchexpr patchmode " +
  "path !preserveindent previewheight previewpopup !previewwindow printdevice " +
  "printencoding printexpr printfont printheader printmbcharset printmbfont " +
  "printoptions !prompt pumheight pummaxwidth pumwidth quickfixtextfunc " +
  "quoteescape !readonly redrawtime regexpengine !relativenumber !remap " +
  "report !ruler rulerformat runtimepath scroll !scrollbind scrolljump " +
  "scrolloff scrollopt sections !secure selection selectmode sessionoptions " +
  "shell shellcmdflag shellpipe shellquote shellredir !shelltemp shellxescape " +
  "shellxquote !shiftround shiftwidth shortmess !shortname showbreak !showcmd " +
  "showcmdloc !showfulltag !showmatch !showmode showtabline sidescroll " +
  "sidescrolloff signcolumn !smartcase !smartindent !smarttab !smoothscroll " +
  "softtabstop !spell spellcapcheck spellfile spelllang spelloptions " +
  "spellsuggest !splitbelow splitkeep !splitright !startofline statusline " +
  "suffixes suffixesadd !swapfile swapsync switchbuf synmaxcol syntax " +
  "tabclose tabline tabpagemax tabstop !tagbsearch tagcase tagfunc taglength " +
  "!tagrelative tags !tagstack term termencoding !termguicolors termwinkey " +
  "termwinscroll termwinsize !terse !textauto !textmode textwidth thesaurus " +
  "thesaurusfunc !tildeop !timeout timeoutlen !title titlelen titleold " +
  "titlestring !ttimeout ttimeoutlen !ttybuiltin !ttyfast ttymouse ttyscroll " +
  "ttytype undodir !undofile undolevels undoreload updatecount updatetime " +
  "verbose verbosefile viewdir viewoptions viminfo viminfofile virtualedit " +
  "!visualbell !warn !weirdinvert whichwrap wildchar wildcharm wildignore " +
  "!wildignorecase !wildmenu wildmode wildoptions wincolor window !winfixbuf " +
  "!winfixheight !winfixwidth winheight winminheight winminwidth winwidth " +
  "!wrap wrapmargin !wrapscan !write !writeany !writebackup writedelay " +
  "!xtermcodes "
)
  .trim()
  .split(" ");
