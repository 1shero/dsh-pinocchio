// Extract the icon embedded in a Windows PE executable, with no child process and
// no native module: walk the resource directory, read the largest RT_GROUP_ICON
// entry, then return that image from RT_ICON.
//
// Modern executables usually store a PNG there, which is returned verbatim; older
// ones store a DIB, which we encode to PNG ourselves (zlib + a minimal encoder).

import fs from 'node:fs/promises'
import zlib from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const RT_ICON = 3
const RT_GROUP_ICON = 14

/** Map an RVA to a file offset using the section table. */
function rvaToOffset(sections, rva) {
  for (const section of sections) {
    if (
      rva >= section.virtualAddress &&
      rva < section.virtualAddress + Math.max(section.virtualSize, section.sizeOfRawData)
    ) {
      return section.pointerToRawData + (rva - section.virtualAddress)
    }
  }
  return -1
}

/** Parse the PE header enough to locate the resource directory. */
function parsePe(buffer) {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) return null
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset + 24 > buffer.length || buffer.readUInt32LE(peOffset) !== 0x00004550) return null

  const coff = peOffset + 4
  const numberOfSections = buffer.readUInt16LE(coff + 2)
  const sizeOfOptionalHeader = buffer.readUInt16LE(coff + 16)
  const optional = coff + 20
  const magic = buffer.readUInt16LE(optional)
  const directoryOffset = magic === 0x20b ? optional + 112 : optional + 96
  const resourceRva = buffer.readUInt32LE(directoryOffset + 16)
  if (!resourceRva) return null

  const sectionTable = optional + sizeOfOptionalHeader
  const sections = []
  for (let index = 0; index < numberOfSections; index += 1) {
    const entry = sectionTable + index * 40
    if (entry + 40 > buffer.length) break
    sections.push({
      virtualAddress: buffer.readUInt32LE(entry + 12),
      sizeOfRawData: buffer.readUInt32LE(entry + 16),
      pointerToRawData: buffer.readUInt32LE(entry + 20),
      virtualSize: buffer.readUInt32LE(entry + 8),
    })
  }
  const resourceOffset = rvaToOffset(sections, resourceRva)
  return resourceOffset >= 0 ? { buffer, resourceOffset } : null
}

/** Walk one level of the resource tree; returns [{id, entryOffset}] for leaves. */
function readDirectory(buffer, base, offset) {
  const start = base + offset
  if (start + 16 > buffer.length) return []
  const named = buffer.readUInt16LE(start + 12)
  const ids = buffer.readUInt16LE(start + 14)
  const items = []
  for (let index = 0; index < named + ids; index += 1) {
    const entry = start + 16 + index * 8
    if (entry + 8 > buffer.length) break
    const nameField = buffer.readUInt32LE(entry)
    const dataField = buffer.readUInt32LE(entry + 4)
    items.push({
      id: nameField & 0x80000000 ? null : nameField,
      isDirectory: (dataField & 0x80000000) !== 0,
      offset: dataField & 0x7fffffff,
    })
  }
  return items
}

/** Data entry: RVA, size and codepage of a resource leaf. */
function readDataEntry(buffer, base, offset) {
  const start = base + offset
  if (start + 16 > buffer.length) return null
  return {
    rva: buffer.readUInt32LE(start),
    size: buffer.readUInt32LE(start + 4),
  }
}

/** Encode raw RGBA pixels as a PNG buffer. */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4)
  }

  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([length, body, crc])
  }

  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

let crcTable = null
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
  }
  let crc = -1
  for (let index = 0; index < buffer.length; index += 1) crc = crcTable[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  return crc ^ -1
}

/** Convert a DIB icon image (BITMAPINFOHEADER + pixels + AND mask) to PNG. */
function dibToPng(dib) {
  const headerSize = dib.readUInt32LE(0)
  const width = dib.readInt32LE(4)
  const doubleHeight = dib.readInt32LE(8)
  const height = Math.abs(doubleHeight) / 2
  const bitCount = dib.readUInt16LE(14)
  if (width <= 0 || height <= 0 || headerSize < 40) return null

  const rgba = Buffer.alloc(width * height * 4)
  const pixelOffset = headerSize
  for (let y = 0; y < height; y += 1) {
    const sourceRow = height - 1 - y
    for (let x = 0; x < width; x += 1) {
      let a = 255
      let r = 0
      let g = 0
      let b = 0
      if (bitCount === 32) {
        const offset = pixelOffset + (sourceRow * width + x) * 4
        if (offset + 3 >= dib.length) return null
        b = dib[offset]
        g = dib[offset + 1]
        r = dib[offset + 2]
        a = dib[offset + 3]
      } else if (bitCount === 24) {
        const offset = pixelOffset + (sourceRow * width + x) * 3
        if (offset + 2 >= dib.length) return null
        b = dib[offset]
        g = dib[offset + 1]
        r = dib[offset + 2]
      } else {
        return null
      }
      const target = (y * width + x) * 4
      rgba[target] = r
      rgba[target + 1] = g
      rgba[target + 2] = b
      rgba[target + 3] = a
    }
  }
  return encodePng(width, height, rgba)
}

/**
 * Read one specific icon id from a PE image (DLLs hold many).
 * @param {string} file absolute path
 * @param {number} wantedId RT_GROUP_ICON id
 * @returns {Promise<Buffer | null>}
 */
export async function peIconById(file, wantedId) {
  let buffer
  try {
    buffer = await fs.readFile(file)
  } catch (error) {
    return null
  }
  const pe = parsePe(buffer)
  if (!pe) return null
  const groupRoot = readDirectory(buffer, pe.resourceOffset, 0).find((item) => item.id === RT_GROUP_ICON)
  if (!groupRoot) return null
  const groupNames = readDirectory(buffer, pe.resourceOffset, groupRoot.offset)
  const groups = groupNames.filter((item) => item.id === wantedId)
  if (groups.length === 0) return null
  const groupData = readDirectory(buffer, pe.resourceOffset, groups[0].offset)[0]
  if (!groupData) return null
  const groupEntry = readDataEntry(buffer, pe.resourceOffset, groupData.offset)
  if (!groupEntry) return null
  const groupOffset = rvaToOffset(sectionsOf(buffer), groupEntry.rva)
  if (groupOffset < 0) return null
  const groupBuffer = buffer.subarray(groupOffset, groupOffset + groupEntry.size)
  if (groupBuffer.length < 6) return null

  const count = groupBuffer.readUInt16LE(4)
  const candidates = []
  for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 14
    if (entry + 14 > groupBuffer.length) break
    const width = groupBuffer[entry] === 0 ? 256 : groupBuffer[entry]
    const height = groupBuffer[entry + 1] === 0 ? 256 : groupBuffer[entry + 1]
    candidates.push({
      score: Math.abs(width - 48) + Math.abs(height - 48),
      iconId: groupBuffer.readUInt16LE(entry + 12),
    })
  }
  candidates.sort((left, right) => left.score - right.score)

  const icons = readDirectory(buffer, pe.resourceOffset, 0).find((item) => item.id === RT_ICON)
  if (!icons) return null
  const iconNames = readDirectory(buffer, pe.resourceOffset, icons.offset)
  const sections = sectionsOf(buffer)
  for (const candidate of candidates) {
    const iconName = iconNames.find((item) => item.id === candidate.iconId)
    if (!iconName) continue
    const iconData = readDirectory(buffer, pe.resourceOffset, iconName.offset)[0]
    if (!iconData) continue
    const iconEntry = readDataEntry(buffer, pe.resourceOffset, iconData.offset)
    if (!iconEntry) continue
    const iconOffset = rvaToOffset(sections, iconEntry.rva)
    if (iconOffset < 0) continue
    const image = buffer.subarray(iconOffset, iconOffset + iconEntry.size)
    if (image.length === 0) continue
    if (image.length > 8 && image.subarray(0, 8).equals(PNG_SIGNATURE)) return image
    const png = dibToPng(image)
    if (png) return png
  }
  return null
}

/** List the RT_GROUP_ICON ids present in a PE image. */
export async function peIconIds(file) {
  let buffer
  try {
    buffer = await fs.readFile(file)
  } catch (error) {
    return []
  }
  const pe = parsePe(buffer)
  if (!pe) return []
  const groupRoot = readDirectory(buffer, pe.resourceOffset, 0).find((item) => item.id === RT_GROUP_ICON)
  if (!groupRoot) return []
  return readDirectory(buffer, pe.resourceOffset, groupRoot.offset)
    .map((item) => item.id)
    .filter((id) => typeof id === 'number')
    .sort((left, right) => left - right)
}

/**
 * Same result as exeIcon, but reads only the PE header and the resource section.
 * Falls back to the full read when the fast path cannot resolve the section.
 * @param {string} file absolute path
 * @returns {Promise<Buffer | null>}
 */
export async function exeIconFast(file) {
  const fsPromises = await import('node:fs/promises')
  let handle = null
  try {
    handle = await fsPromises.open(file, 'r')
    const header = Buffer.alloc(65536)
    const headerRead = await handle.read(header, 0, header.length, 0)
    if (headerRead.bytesRead < 0x40) return null
    if (header.readUInt16LE(0) !== 0x5a4d) return null
    const peOffset = header.readUInt32LE(0x3c)
    if (peOffset + 24 > headerRead.bytesRead) return null
    if (header.readUInt32LE(peOffset) !== 0x00004550) return null

    const coff = peOffset + 4
    const numberOfSections = header.readUInt16LE(coff + 2)
    const sizeOfOptionalHeader = header.readUInt16LE(coff + 16)
    const optional = coff + 20
    const magic = header.readUInt16LE(optional)
    const directoryOffset = magic === 0x20b ? optional + 112 : optional + 96
    const resourceRva = header.readUInt32LE(directoryOffset + 16)
    if (!resourceRva) return null

    const sectionTable = optional + sizeOfOptionalHeader
    let target = null
    for (let index = 0; index < numberOfSections; index += 1) {
      const entry = sectionTable + index * 40
      if (entry + 40 > headerRead.bytesRead) break
      const section = {
        virtualAddress: header.readUInt32LE(entry + 12),
        sizeOfRawData: header.readUInt32LE(entry + 16),
        pointerToRawData: header.readUInt32LE(entry + 20),
        virtualSize: header.readUInt32LE(entry + 8),
      }
      if (
        resourceRva >= section.virtualAddress &&
        resourceRva < section.virtualAddress + Math.max(section.virtualSize, section.sizeOfRawData)
      ) {
        target = section
        break
      }
    }
    if (!target || target.sizeOfRawData === 0) return null

    const buffer = Buffer.alloc(trainSize(target.sizeOfRawData))
    const sectionRead = await handle.read(buffer, 0, buffer.length, target.pointerToRawData)
    if (sectionRead.bytesRead <= 0) return null

    // Within the slice, RVAs become (rva - section.virtualAddress).
    const toOffset = (rva) => rva - target.virtualAddress
    const groupRoot = readDirectory(buffer, 0, toOffset(resourceRva)).find((item) => item.id === RT_GROUP_ICON)
    if (!groupRoot) return null
    const groupNames = readDirectory(buffer, 0, groupRoot.offset)
    const groupData = groupNames.length > 0 ? readDirectory(buffer, 0, groupNames[0].offset)[0] : null
    if (!groupData) return null
    const groupEntry = readDataEntry(buffer, 0, groupData.offset)
    if (!groupEntry) return null

    const groupBuffer = buffer.subarray(toOffset(groupEntry.rva), toOffset(groupEntry.rva) + groupEntry.size)
    if (groupBuffer.length < 6) return null
    const count = groupBuffer.readUInt16LE(4)
    const candidates = []
    for (let index = 0; index < count; index += 1) {
      const entry = 6 + index * 14
      if (entry + 14 > groupBuffer.length) break
      const width = groupBuffer[entry] === 0 ? 256 : groupBuffer[entry]
      const height = groupBuffer[entry + 1] === 0 ? 256 : groupBuffer[entry + 1]
      candidates.push({
        score: Math.abs(width - 48) + Math.abs(height - 48),
        iconId: groupBuffer.readUInt16LE(entry + 12),
      })
    }
    candidates.sort((left, right) => left.score - right.score)
    if (candidates.length === 0) return null

    const icons = readDirectory(buffer, 0, toOffset(resourceRva)).find((item) => item.id === RT_ICON)
    if (!icons) return null
    const iconNames = readDirectory(buffer, 0, icons.offset)
    for (const candidate of candidates) {
      const iconName = iconNames.find((item) => item.id === candidate.iconId) || iconNames[0]
      if (!iconName) continue
      const iconData = readDirectory(buffer, 0, iconName.offset)[0]
      if (!iconData) continue
      const iconEntry = readDataEntry(buffer, 0, iconData.offset)
      if (!iconEntry) continue
      const start = toOffset(iconEntry.rva)
      if (start < 0 || start >= buffer.length) continue
      const image = buffer.subarray(start, start + iconEntry.size)
      if (image.length === 0) continue
      if (image.length > 8 && image.subarray(0, 8).equals(PNG_SIGNATURE)) return image
      const png = dibToPng(image)
      if (png) return png
    }
    return null
  } catch (error) {
    return null
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch (error) {
        /* already closed */
      }
    }
  }
}

/** Guard against absurd section sizes (some installers pad resources). */
function trainSize(size) {
  const limit = 16 * 1024 * 1024
  return size > limit ? limit : size
}

/**
 * Read the largest embedded icon of an executable as PNG bytes.
 * @param {string} file absolute path
 * @returns {Promise<Buffer | null>}
 */
export async function exeIcon(file) {
  const fast = await exeIconFast(file)
  if (fast) return fast

  let buffer
  try {
    buffer = await fs.readFile(file)
  } catch (error) {
    return null
  }
  const pe = parsePe(buffer)
  if (!pe) return null

  const groups = readDirectory(buffer, pe.resourceOffset, 0).find((item) => item.id === RT_GROUP_ICON)
  if (!groups) return null
  const groupNames = readDirectory(buffer, pe.resourceOffset, groups.offset)
  const groupData = groupNames.length > 0 ? readDirectory(buffer, pe.resourceOffset, groupNames[0].offset)[0] : null
  if (!groupData) return null
  const groupEntry = readDataEntry(buffer, pe.resourceOffset, groupData.offset)
  if (!groupEntry) return null

  const groupOffset = rvaToOffset(pe.buffer ? sectionsOf(buffer) : [], groupEntry.rva)
  const groupBuffer = groupOffset >= 0 ? buffer.subarray(groupOffset, groupOffset + groupEntry.size) : null
  if (!groupBuffer || groupBuffer.length < 6) return null

  // GRPICONDIR: u16 reserved, u16 type, u16 count, then 14-byte entries.
  const count = groupBuffer.readUInt16LE(4)
  const candidates = []
  for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 14
    if (entry + 14 > groupBuffer.length) break
    const width = groupBuffer[entry] === 0 ? 256 : groupBuffer[entry]
    const height = groupBuffer[entry + 1] === 0 ? 256 : groupBuffer[entry + 1]
    const iconId = groupBuffer.readUInt16LE(entry + 12)
    // Prefer ~48px: large entries cost many KB for a 40px slot.
    candidates.push({ score: Math.abs(width - 48) + Math.abs(height - 48), iconId })
  }
  candidates.sort((left, right) => left.score - right.score)
  if (candidates.length === 0) return null

  const icons = readDirectory(buffer, pe.resourceOffset, 0).find((item) => item.id === RT_ICON)
  if (!icons) return null
  const iconNames = readDirectory(buffer, pe.resourceOffset, icons.offset)
  const sections = sectionsOf(buffer)

  for (const candidate of candidates) {
    const iconName = iconNames.find((item) => item.id === candidate.iconId) || iconNames[0]
    if (!iconName) continue
    const iconData = readDirectory(buffer, pe.resourceOffset, iconName.offset)[0]
    if (!iconData) continue
    const iconEntry = readDataEntry(buffer, pe.resourceOffset, iconData.offset)
    if (!iconEntry) continue
    const iconOffset = rvaToOffset(sections, iconEntry.rva)
    if (iconOffset < 0) continue
    const image = buffer.subarray(iconOffset, iconOffset + iconEntry.size)
    if (image.length === 0) continue
    if (image.length > 8 && image.subarray(0, 8).equals(PNG_SIGNATURE)) return image
    const png = dibToPng(image)
    if (png) return png
  }
  return null
}

/** Section table of a PE image, for RVA translation. */
function sectionsOf(buffer) {
  const peOffset = buffer.readUInt32LE(0x3c)
  const coff = peOffset + 4
  const numberOfSections = buffer.readUInt16LE(coff + 2)
  const sizeOfOptionalHeader = buffer.readUInt16LE(coff + 16)
  const optional = coff + 20
  const sectionTable = optional + sizeOfOptionalHeader
  const sections = []
  for (let index = 0; index < numberOfSections; index += 1) {
    const entry = sectionTable + index * 40
    if (entry + 40 > buffer.length) break
    sections.push({
      virtualAddress: buffer.readUInt32LE(entry + 12),
      sizeOfRawData: buffer.readUInt32LE(entry + 16),
      pointerToRawData: buffer.readUInt32LE(entry + 20),
      virtualSize: buffer.readUInt32LE(entry + 8),
    })
  }
  return sections
}
