import {
  applyDraggableScreenPosition,
  probeDraggableScreenRect,
  type WindowScreenRect,
} from "./scriptLogWindowCoords.js"
import { domDocument } from "./domAccess.js"

interface FloatingWindowOptions {
  title?: string
  content?: string | HTMLElement
  x?: number
  y?: number
  width?: number | string
  height?: number | string
  draggable?: boolean
  collapsible?: boolean
  closable?: boolean
  attachTo?: HTMLElement
  id?: string
  isVisible?: boolean
  isCollapsed?: boolean
  /** overview = character overview table chrome; tail = script log window (no inner padding). */
  contentChrome?: "overview" | "tail"
}

// Function to extract CSS classes from the existing overview element
function extractCSSClasses(): typeof CSS_CLASSES {
  const overviewElement = domDocument().querySelector('[class*="-overviewContainer"]') as HTMLElement

  if (!overviewElement) {
    throw new Error("Could not find overview container element to extract CSS classes")
  }

  // Extract classes using selectors from the overview element structure
  const dragContainer = overviewElement.querySelector(".drag") as HTMLElement
  const header = overviewElement.querySelector('[class*="-header"]') as HTMLElement
  const headerIcon = header?.querySelector("svg") as SVGElement
  const headerTitle = header?.querySelector("p") as HTMLElement
  const collapseButton = header?.querySelector("button") as HTMLButtonElement
  const collapseIcon = collapseButton?.querySelector("svg") as SVGElement
  const touchRipple = collapseButton?.querySelector('[class*="MuiTouchRipple"]') as HTMLElement
  const collapseContainer = overviewElement.querySelector('[class*="MuiCollapse-root"]') as HTMLElement
  const collapseWrapper = collapseContainer?.querySelector('[class*="MuiCollapse-wrapper"]') as HTMLElement
  const wrapperInner = collapseWrapper?.querySelector('[class*="MuiCollapse-wrapperInner"]') as HTMLElement
  const table = wrapperInner?.querySelector("table") as HTMLTableElement
  const tbody = table?.querySelector("tbody") as HTMLTableSectionElement
  // Get the 4th table row paragraph for correct typography styling
  const typographyElements = tbody?.querySelectorAll("tr > th > p")
  const typography = typographyElements?.[3] as HTMLElement // 4th element (0-indexed)
  // Get the parent elements for other classes
  const tableCell = typography?.parentElement as HTMLTableCellElement
  const tableRow = tableCell?.parentElement as HTMLTableRowElement

  // Helper function to extract css-* class from element
  const extractCssClass = (element: HTMLElement | SVGElement | null): string => {
    if (!element) return ""
    const classList = Array.from(element.classList)
    return classList.find((cls) => cls.startsWith("css-")) || ""
  }

  return {
    overviewContainer: extractCssClass(overviewElement),
    dragContainer: extractCssClass(dragContainer),
    header: extractCssClass(header),
    headerIcon: extractCssClass(headerIcon),
    headerTitle: extractCssClass(headerTitle),
    visibilityToggle: extractCssClass(collapseButton),
    collapseIcon: extractCssClass(collapseIcon),
    touchRipple: extractCssClass(touchRipple),
    collapse: extractCssClass(collapseContainer),
    collapseWrapper: extractCssClass(collapseWrapper),
    collapseWrapperInner: extractCssClass(wrapperInner),
    table: extractCssClass(table),
    tableBody: extractCssClass(tbody),
    tableRow: extractCssClass(tableRow),
    tableCell: extractCssClass(tableCell),
    typography: extractCssClass(typography),
  }
}

// CSS class constants - will be initialized when FloatingWindow is created
let CSS_CLASSES = {
  overviewContainer: "",
  dragContainer: "",
  header: "",
  headerIcon: "",
  headerTitle: "",
  visibilityToggle: "",
  collapseIcon: "",
  touchRipple: "",
  collapse: "",
  collapseWrapper: "",
  collapseWrapperInner: "",
  table: "",
  tableBody: "",
  tableRow: "",
  tableCell: "",
  typography: "",
}

export class FloatingWindow {
  private element: HTMLElement | null = null
  private isDragging = false
  private dragOffset = { x: 0, y: 0 }
  private isCollapsed = false
  private onMouseMove: ((e: MouseEvent) => void) | null = null
  private onMouseUp: (() => void) | null = null
  private resizeObserver: ResizeObserver | null = null
  private title: string
  private content: string | HTMLElement
  private x: number
  private y: number
  private width: number | string = "auto"
  private height: number | string = "auto"
  private isVisible: boolean
  private hasCustomPosition: boolean
  private contentHost: HTMLElement | null = null
  private options: Required<Omit<FloatingWindowOptions, "attachTo" | "id" | "contentChrome">> & {
    attachTo?: HTMLElement
    id?: string
    contentChrome: "overview" | "tail"
  }

  constructor(options: FloatingWindowOptions) {
    // Initialize CSS classes from existing overview element
    try {
      CSS_CLASSES = extractCSSClasses()
    } catch (error) {
      console.warn("Could not extract CSS classes from overview element, using defaults:", error)
    }

    this.title = options.title || "Floating Window"
    this.content = options.content || "Content"
    this.hasCustomPosition = options.x !== undefined && options.y !== undefined
    this.x = options.x ?? 100
    this.y = options.y ?? 100
    this.width = options.width || "auto"
    this.height = options.height || "auto"
    this.isVisible = options.isVisible !== false
    this.isCollapsed = options.isCollapsed || false
    this.options = {
      title: this.title,
      content: this.content,
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
      draggable: options.draggable !== false,
      collapsible: options.collapsible !== false,
      closable: options.closable !== false,
      isVisible: this.isVisible,
      isCollapsed: this.isCollapsed,
      attachTo: options.attachTo,
      id: options.id,
      contentChrome: options.contentChrome ?? "overview",
    }

    this.createElement()
    this.attachEventListeners()
  }

  private createSvgIcon(classes: string, testId: string, pathData: string): SVGElement {
    const svg = domDocument().createElementNS("http://www.w3.org/2000/svg", "svg")
    svg.setAttribute("class", classes)
    svg.setAttribute("focusable", "false")
    svg.setAttribute("aria-hidden", "true")
    svg.setAttribute("viewBox", "0 0 24 24")
    svg.setAttribute("data-testid", testId)
    svg.innerHTML = pathData
    return svg
  }

  private createButton(classes: string, ariaLabel: string, onClick: () => void): HTMLButtonElement {
    const button = domDocument().createElement("button")
    button.className = classes
    button.setAttribute("tabindex", "0")
    button.setAttribute("type", "button")
    button.setAttribute("aria-label", ariaLabel)
    button.onclick = onClick

    // Add touch ripple for MUI consistency
    const touchRipple = domDocument().createElement("span")
    touchRipple.className = `MuiTouchRipple-root ${CSS_CLASSES.touchRipple}`
    button.appendChild(touchRipple)

    return button
  }

  private createCollapseButton(): HTMLButtonElement {
    const collapseBtn = this.createButton(
      `MuiButtonBase-root MuiButton-root MuiButton-text MuiButton-textPrimary MuiButton-sizeSmall MuiButton-textSizeSmall MuiButton-root MuiButton-text MuiButton-textPrimary MuiButton-sizeSmall MuiButton-textSizeSmall ${CSS_CLASSES.visibilityToggle}`,
      "expand or collapse character overview",
      () => this.toggle()
    )

    const collapseSvg = this.createSvgIcon(
      `MuiSvgIcon-root MuiSvgIcon-colorSecondary MuiSvgIcon-fontSizeMedium ${CSS_CLASSES.collapseIcon}`,
      this.isCollapsed ? "KeyboardArrowDownIcon" : "KeyboardArrowUpIcon",
      this.isCollapsed
        ? '<path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"></path>'
        : '<path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"></path>'
    )

    // Insert SVG before the touch ripple
    collapseBtn.insertBefore(collapseSvg, collapseBtn.firstChild)
    return collapseBtn
  }

  private createCloseButton(): HTMLButtonElement {
    const closeBtn = this.createButton(
      `MuiButtonBase-root MuiButton-root MuiButton-text MuiButton-textPrimary MuiButton-sizeSmall MuiButton-textSizeSmall ${CSS_CLASSES.visibilityToggle}`,
      "close window",
      () => this.close()
    )

    const closeSvg = this.createSvgIcon(
      `MuiSvgIcon-root MuiSvgIcon-colorSecondary MuiSvgIcon-fontSizeMedium ${CSS_CLASSES.collapseIcon}`,
      "CloseIcon",
      '<path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"></path>'
    )

    // Insert SVG before the touch ripple
    closeBtn.insertBefore(closeSvg, closeBtn.firstChild)
    return closeBtn
  }

  private createHeader(): HTMLElement {
    const header = domDocument().createElement("div")
    header.className = `MuiBox-root ${CSS_CLASSES.header}`

    // Create icon SVG
    const iconSvg = this.createSvgIcon(
      `MuiSvgIcon-root MuiSvgIcon-colorSecondary MuiSvgIcon-fontSizeMedium ${CSS_CLASSES.headerIcon}`,
      "EqualizerIcon",
      '<path d="M10 20h4V4h-4v16zm-6 0h4v-8H4v8zM16 9v11h4V9h-4z"></path>'
    )

    // Create title
    const title = domDocument().createElement("p")
    title.className = `MuiTypography-root MuiTypography-body1 ${CSS_CLASSES.headerTitle}`
    title.textContent = this.options.title

    // Add icon and title to header
    header.appendChild(iconSvg)
    header.appendChild(title)

    // Add buttons
    if (this.options.collapsible) {
      header.appendChild(this.createCollapseButton())
    }

    if (this.options.closable) {
      header.appendChild(this.createCloseButton())
    }

    return header
  }

  private mountContent(host: HTMLElement, content: string | HTMLElement): void {
    host.replaceChildren()
    if (typeof content === "string") {
      const paragraph = domDocument().createElement("p")
      paragraph.className = `MuiTypography-root MuiTypography-body1 ${CSS_CLASSES.typography}`
      paragraph.style.margin = "0"
      paragraph.style.padding = "0"
      paragraph.innerHTML = content
      host.appendChild(paragraph)
    } else {
      host.appendChild(content)
    }
  }

  private applyTailChrome(): void {
    if (!this.element || this.options.contentChrome !== "tail") return

    this.element.style.padding = "0"
    this.element.style.margin = "0"
    this.element.style.boxSizing = "border-box"

    const logShell = domDocument().querySelector(".react-draggable .react-resizable")?.parentElement
    if (logShell instanceof HTMLElement) {
      const shellStyle = getComputedStyle(logShell)
      if (shellStyle.borderTopWidth !== "0px") {
        this.element.style.border = shellStyle.border
      }
    }

    const contentArea = this.element.children[1] as HTMLElement | undefined
    if (contentArea) {
      contentArea.style.margin = "0"
    }

    for (const el of Array.from(
      this.element.querySelectorAll(".MuiCollapse-wrapper, .MuiCollapse-wrapperInner, .floating-window-content")
    )) {
      if (el instanceof HTMLElement) {
        el.style.padding = "0"
        el.style.margin = "0"
      }
    }

    if (this.contentHost) {
      this.contentHost.style.padding = "0"
      this.contentHost.style.margin = "0"
    }
  }

  private createContentArea(): HTMLElement {
    const contentArea = domDocument().createElement("div")
    contentArea.style.minHeight = "0px"
    contentArea.style.transitionDuration = "300ms"
    contentArea.style.width = "100%" // Ensure the collapse root fills horizontally

    // Set initial collapse state
    if (this.isCollapsed) {
      contentArea.className = `MuiCollapse-root MuiCollapse-vertical ${CSS_CLASSES.collapse}`
      contentArea.style.height = "0px"
      contentArea.style.overflow = "hidden"
    } else {
      contentArea.className = `MuiCollapse-root MuiCollapse-vertical MuiCollapse-entered ${CSS_CLASSES.collapse}`
      contentArea.style.height = "auto"
      contentArea.style.overflow = "visible"
    }

    // Create the MuiCollapse wrapper structure
    const collapseWrapper = domDocument().createElement("div")
    collapseWrapper.className = `MuiCollapse-wrapper MuiCollapse-vertical ${CSS_CLASSES.collapseWrapper}`

    const wrapperInner = domDocument().createElement("div")
    wrapperInner.className = `MuiCollapse-wrapperInner MuiCollapse-vertical ${CSS_CLASSES.collapseWrapperInner}`

    if (this.options.contentChrome === "tail") {
      const contentHost = domDocument().createElement("div")
      contentHost.className = "floating-window-content"
      contentHost.style.padding = "0"
      contentHost.style.margin = "0"
      contentHost.style.width = "100%"
      contentHost.style.boxSizing = "border-box"
      this.contentHost = contentHost
      this.mountContent(contentHost, this.options.content)
      wrapperInner.appendChild(contentHost)
    } else {
      // Create MUI table structure (overview-style)
      const table = domDocument().createElement("table")
      table.className = `MuiTable-root ${CSS_CLASSES.table}`

      const tbody = domDocument().createElement("tbody")
      tbody.className = `MuiTableBody-root ${CSS_CLASSES.tableBody}`

      const tableRow = domDocument().createElement("tr")
      tableRow.className = `MuiTableRow-root ${CSS_CLASSES.tableRow}`

      const tableCell = domDocument().createElement("th")
      tableCell.className = `MuiTableCell-root MuiTableCell-body MuiTableCell-sizeMedium ${CSS_CLASSES.tableCell}`
      tableCell.setAttribute("scope", "row")
      tableCell.style.padding = "0"
      tableCell.style.margin = "0"
      tableCell.style.border = "none"
      this.contentHost = tableCell
      this.mountContent(tableCell, this.options.content)

      tableRow.appendChild(tableCell)
      tbody.appendChild(tableRow)
      table.appendChild(tbody)
      table.style.borderCollapse = "collapse"
      table.style.borderSpacing = "0"
      table.style.width = "100%"
      wrapperInner.appendChild(table)
    }

    // Assemble the structure: contentArea > collapseWrapper > wrapperInner > content
    collapseWrapper.appendChild(wrapperInner)
    contentArea.appendChild(collapseWrapper)

    return contentArea
  }

  private positionWindow(overviewElement: HTMLElement): void {
    // Always use auto width to fit content
    this.element!.style.width = "auto"
    // Apply max-width constraint if specified
    if (this.options.width) {
      this.element!.style.maxWidth = `${this.options.width}px`
    } else {
      this.element!.style.maxWidth = "none"
    }

    let windowX = this.x
    let windowY = this.y

    // If position was not explicitly provided, calculate relative to overview
    if (!this.hasCustomPosition) {
      // Get the transform values of the overview element
      const style = getComputedStyle(overviewElement)
      const matrix = new DOMMatrix(style.transform)
      const overviewX = matrix.m41 || 0
      const overviewY = matrix.m42 || 0

      // Get overview element width for proper positioning
      const overviewRect = overviewElement.getBoundingClientRect()

      // Position so the left edge is 20px from the right edge of overview
      windowX = overviewX - overviewRect.width - 20
      windowY = overviewY
    }

    // Apply transform positioning
    this.element!.style.transform = `translate(${windowX}px, ${windowY}px)`
  }

  private createElement(): void {
    // Find the overview element to copy styling and position next to it
    const overviewElement = domDocument().querySelector('[class*="-overviewContainer"]') as HTMLElement

    if (!overviewElement) {
      throw new Error("Could not find overview container element")
    }

    // Create main container with exact MUI classes
    this.element = domDocument().createElement("div")
    this.element.className = `MuiPaper-root MuiPaper-elevation MuiPaper-elevation1 react-draggable react-draggable-dragged floating ${CSS_CLASSES.overviewContainer}`

    // Set ID if provided
    if (this.options.id) {
      this.element.id = this.options.id
    }

    const dragContainer = domDocument().createElement("div")
    dragContainer.className = `drag MuiBox-root ${CSS_CLASSES.dragContainer}`

    const header = this.createHeader()
    dragContainer.appendChild(header)

    const contentArea = this.createContentArea()

    this.element.appendChild(dragContainer)
    this.element.appendChild(contentArea)

    overviewElement.parentNode!.insertBefore(this.element, overviewElement.nextSibling)
    this.positionWindow(overviewElement)
    this.applyTailChrome()
  }

  private attachEventListeners(): void {
    if (!this.element || !this.options.draggable) return

    const dragHandle = this.element.querySelector(".drag") as HTMLElement
    if (!dragHandle) return

    dragHandle.addEventListener("mousedown", (e) => {
      this.isDragging = true
      // Get the current transform values to maintain position
      const style = getComputedStyle(this.element!)
      const matrix = new DOMMatrix(style.transform)
      const currentX = matrix.m41 || 0
      const currentY = matrix.m42 || 0

      // Calculate offset from mouse position to current window position
      this.dragOffset.x = e.clientX - currentX
      this.dragOffset.y = e.clientY - currentY
      e.preventDefault()
    })

    this.onMouseMove = (e) => {
      if (!this.isDragging || !this.element) return

      let x = e.clientX - this.dragOffset.x
      let y = e.clientY - this.dragOffset.y

      // Get parent container bounds to constrain movement
      const parent = this.element.parentElement
      if (parent) {
        const parentRect = parent.getBoundingClientRect()
        const elementRect = this.element.getBoundingClientRect()

        // Calculate boundaries (negative to 0 for transform translate)
        const maxX = 0 // Right boundary
        const minY = 0 // Top boundary
        const minX = -(parentRect.width - elementRect.width) // Left boundary
        const maxY = parentRect.height - elementRect.height // Bottom boundary

        // Constrain movement within parent bounds
        x = Math.max(minX, Math.min(maxX, x))
        y = Math.max(minY, Math.min(maxY, y))
      }

      this.element.style.transform = `translate(${x}px, ${y}px)`
    }

    domDocument().addEventListener("mousemove", this.onMouseMove)

    this.onMouseUp = () => {
      this.isDragging = false
    }

    domDocument().addEventListener("mouseup", this.onMouseUp)

    // Handle parent container resize
    const parent = this.element.parentElement
    if (parent) {
      this.resizeObserver = new ResizeObserver(() => {
        this.constrainToParentBounds()
      })
      this.resizeObserver.observe(parent)
    }
  }

  private constrainToParentBounds(): void {
    if (!this.element) return

    const parent = this.element.parentElement
    if (!parent) return

    // Get current position
    const style = getComputedStyle(this.element)
    const matrix = new DOMMatrix(style.transform)
    let currentX = matrix.m41 || 0
    let currentY = matrix.m42 || 0

    // Get bounds
    const parentRect = parent.getBoundingClientRect()
    const elementRect = this.element.getBoundingClientRect()

    // Calculate boundaries
    const maxX = 0 // Right boundary
    const minY = 0 // Top boundary
    const minX = -(parentRect.width - elementRect.width) // Left boundary
    const maxY = parentRect.height - elementRect.height // Bottom boundary

    // Constrain current position within bounds
    currentX = Math.max(minX, Math.min(maxX, currentX))
    currentY = Math.max(minY, Math.min(maxY, currentY))

    // Apply corrected position
    this.element.style.transform = `translate(${currentX}px, ${currentY}px)`
  }

  public toggle(): void {
    this.isCollapsed = !this.isCollapsed
    const contentArea = this.element?.children[1] as HTMLElement // Second child is content area
    const collapseBtn = this.element?.querySelector(`.${CSS_CLASSES.visibilityToggle}`) as HTMLElement
    const collapseSvg = collapseBtn?.querySelector("svg") as SVGElement

    if (contentArea) {
      if (this.isCollapsed) {
        // Collapse: set height to 0, hide overflow, and update classes
        contentArea.style.height = "0px"
        contentArea.style.minHeight = "0px"
        contentArea.style.overflow = "hidden"
        contentArea.style.borderTop = "none"
        contentArea.style.marginBottom = this.options.contentChrome === "tail" ? "0" : "1px"
        contentArea.className = `MuiCollapse-root MuiCollapse-vertical ${CSS_CLASSES.collapse}`
      } else {
        // Expand: restore height, show content, and update classes
        contentArea.style.height = "auto"
        contentArea.style.minHeight = "0px"
        contentArea.style.overflow = "visible"
        if (this.options.contentChrome === "tail") {
          contentArea.style.borderTop = "none"
          contentArea.style.marginBottom = "0"
          contentArea.style.margin = "0"
        } else {
          contentArea.style.borderTop = ""
          contentArea.style.marginBottom = "0px"
        }
        contentArea.className = `MuiCollapse-root MuiCollapse-vertical MuiCollapse-entered ${CSS_CLASSES.collapse}`
      }
    }

    if (collapseSvg) {
      // Update SVG icon and data-testid
      collapseSvg.setAttribute("data-testid", this.isCollapsed ? "KeyboardArrowDownIcon" : "KeyboardArrowUpIcon")
      collapseSvg.innerHTML = this.isCollapsed
        ? '<path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"></path>'
        : '<path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"></path>'
    }

    // Adjust window width based on collapse state
    if (this.element) {
      // Always use auto width
      this.element.style.width = "auto"

      if (this.isCollapsed) {
        // When collapsed, remove max-width to shrink to fit header content only
        this.element.style.maxWidth = "none"
      } else {
        // When expanded, restore configured max-width (or none if not specified)
        if (this.options.width) {
          this.element.style.maxWidth = `${this.options.width}px`
        } else {
          this.element.style.maxWidth = "none"
        }
      }
      this.element.style.height = "auto"
    }
  }

  public close(): void {
    if (this.onMouseMove) {
      domDocument().removeEventListener("mousemove", this.onMouseMove)
      this.onMouseMove = null
    }
    if (this.onMouseUp) {
      domDocument().removeEventListener("mouseup", this.onMouseUp)
      this.onMouseUp = null
    }
    this.resizeObserver?.disconnect()
    this.resizeObserver = null

    if (this.element && this.element.parentNode) {
      this.element.parentNode.removeChild(this.element)
      this.element = null
    }
  }

  public show(): void {
    if (this.element) {
      this.element.style.display = "block"
    }
  }

  public hide(): void {
    if (this.element) {
      this.element.style.display = "none"
    }
  }

  public updateContent(newContent: string | HTMLElement): void {
    if (!this.contentHost) return
    this.mountContent(this.contentHost, newContent)
  }

  public updateTitle(newTitle: string): void {
    if (!this.element) return

    const titleElement = this.element.querySelector("p")
    if (titleElement) {
      titleElement.textContent = newTitle
    }
  }

  public setPosition(x: number, y: number): void {
    this.x = x
    this.y = y
    if (this.element) {
      this.element.style.transform = `translate(${x}px, ${y}px)`
    }
  }

  /** Viewport top-left from tail handoff; does not force outer height. */
  public setScreenRect(rect: WindowScreenRect): void {
    if (!this.element) return
    this.setScreenPosition(rect.x, rect.y)
    this.element.style.width = `${rect.width}px`
    this.element.style.maxWidth = `${rect.width}px`
    this.element.style.height = "auto"
    if (rect.height > 0) {
      this.element.style.maxHeight = `${rect.height}px`
    }
  }

  /** Viewport x/y only — used after width changes so the left edge stays put. */
  public setScreenPosition(x: number, y: number): void {
    if (!this.element) return
    applyDraggableScreenPosition(this.element, x, y)
  }

  /** Content width cap; height follows content. */
  public setSize(width: number, height?: number, clipContent = false): void {
    this.width = width
    this.options.width = width
    if (height != null) {
      this.height = height
      this.options.height = height
    }
    if (!this.element) return
    this.element.style.width = `${width}px`
    this.element.style.maxWidth = `${width}px`
    this.element.style.height = "auto"
    if (height != null && height > 0) {
      this.element.style.maxHeight = `${height}px`
    }
    this.element.style.overflowX = "hidden"
    this.element.style.overflowY = clipContent ? "hidden" : "visible"
  }

  public getElement(): HTMLElement | null {
    return this.element
  }

  /**
   * Put the window back into the Overview column when the game re-rendered it away.
   *
   * The windows are inserted as siblings of the overview container, which the game unmounts when
   * the panel is collapsed and recreates when it is opened again. Nothing React owns is touched:
   * this only re-inserts our own element, at the same anchor, if it has been detached.
   */
  public ensureAttached(): void {
    const element = this.element
    // `isConnected` is false only when the element really is out of the document.
    if (!element || element.isConnected !== false) return
    const overview = domDocument().querySelector('[class*="-overviewContainer"]') as HTMLElement | null
    const parent = overview?.parentNode
    if (!overview || !parent) return
    parent.insertBefore(element, overview.nextSibling)
  }
}

/** Transform translate from a floating/overview-style window element. */
export function getFloatingWindowPosition(element: HTMLElement | null): { x: number; y: number } | null {
  if (!element) return null
  const style = getComputedStyle(element)
  const matrix = new DOMMatrix(style.transform)
  return { x: matrix.m41 || 0, y: matrix.m42 || 0 }
}

/** True when the MuiCollapse content area is not expanded. */
export function getFloatingWindowCollapsed(element: HTMLElement | null): boolean {
  if (!element) return false
  const contentArea = element.querySelector('[class*="MuiCollapse-root"]')
  if (!contentArea) return false
  return !contentArea.classList.contains("MuiCollapse-entered")
}

export type FloatingWindowRect = WindowScreenRect

/** Screen-space bounds for a floating window root element. */
export function probeFloatingWindowRect(element: HTMLElement | null): FloatingWindowRect | null {
  if (!element) return null
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) return null
  return probeDraggableScreenRect(element, {
    collapsed: getFloatingWindowCollapsed(element),
  })
}

/** Primary theme color from the game UI (fallback green). */
export function readPrimaryUiColor(): string {
  const primaryElement = domDocument().querySelector('[class*="css-"][class*="-primary"]') as HTMLElement | null
  if (!primaryElement) return "#0f0"
  return getComputedStyle(primaryElement).color || "#0f0"
}

// Convenience function for quick window creation
export function createFloatingWindow(options: FloatingWindowOptions = {}): FloatingWindow {
  return new FloatingWindow(options)
}

// Helper function to create a standard container div for dashboard windows
export function createStandardContainer(primaryColor: string): HTMLDivElement {
  const containerDiv = domDocument().createElement("div")
  containerDiv.style.fontFamily = "inherit"
  containerDiv.style.fontSize = "12px"
  containerDiv.style.whiteSpace = "pre"
  containerDiv.style.lineHeight = "1.2"
  containerDiv.style.color = primaryColor
  containerDiv.style.overflow = "auto"
  return containerDiv
}
