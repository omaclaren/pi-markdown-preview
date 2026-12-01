-- PDF export only. Pandoc copies each local image into the folder TeX runs in, and TeX may
-- read that folder; raw TeX in the same document can redefine \includegraphics to read
-- what it's given as text. So a local image must be a real image or PDF file. Anything
-- else (a text file named as an image, say) is replaced by the image's description, as
-- Pandoc does for one it can't find. Remote and data: images are the document's own.

local function is_image(contents)
  local head = (contents or ""):sub(1, 1024)
  if head:sub(1, 8) == "\137PNG\r\n\26\n" then return true end
  if head:sub(1, 3) == "\255\216\255" then return true end
  if head:sub(1, 5) == "%PDF-" then return true end
  -- SVG, which Pandoc converts for LaTeX: XML (after any byte-order mark) with an svg element.
  local text = head:gsub("^\239\187\191", "")
  return text:match("^%s*<") ~= nil and text:match("<svg[%s>]") ~= nil
end

local function is_local(src)
  local scheme = (src or ""):match("^([%a][%w+.-]*):")
  -- A Windows drive letter is a path, not a scheme.
  return scheme == nil or #scheme == 1 or scheme:lower() == "file"
end

function Image(el)
  if not is_local(el.src) then return nil end
  local ok, _, contents = pcall(pandoc.mediabag.fetch, el.src)
  if ok and is_image(contents) then return nil end
  return el.caption
end
