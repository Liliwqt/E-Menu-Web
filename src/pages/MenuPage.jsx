import { useOperationalAccess } from '../hooks/useOperationalAccess';
import ReadOnlyNotice from '../components/ui/ReadOnlyNotice';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  UtensilsCrossed, Plus, Pencil, Trash2, Star, ImagePlus,
  ScrollText, EyeOff, Eye, ChevronDown, ChevronRight,
} from 'lucide-react';
import Modal from '../components/ui/Modal';
import { useBranchData } from '../context/BranchDataContext';
import { useAuth } from '../context/AuthContext';
import {
  onCategoriesChange, addCategory, removeCategory, renameCategory,
  addItemToFirebase, updateItem, deleteItem, setBestSeller, setItemAvailability,
  compressImage, onMenuLogsChange,
} from '../lib/menuApi';
import ReadState from '../components/ui/ReadState';
import { CAP } from '../lib/permissions';
import { formatCurrency } from '../lib/statisticsUtils';
import '../styles/menu.css';

const peso = (v) => formatCurrency(v);

function slugify(name) {
  return String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `item_${Date.now()}`;
}

function categoryNameError(name) {
  if (!name.trim()) return 'Enter a category name.';
  if (/[.#$[\]/]/.test(name)) return 'Category names cannot contain . # $ [ ] or /.';
  return '';
}

function ItemModal({ mode, branchId, category, itemKey, item, categories, createCategory, onClose }) {
  const [name, setName] = useState(item?.name || '');
  const [price, setPrice] = useState(item?.price ?? '');
  const [description, setDescription] = useState(item?.description || '');
  // Size variants — V1 schema: item.sizes = { [name]: { priceModifier } },
  // Medium (+₱0) always exists; final price = base price + priceModifier.
  const [extraSizes, setExtraSizes] = useState(() => (
    Object.entries(item?.sizes || {})
      .filter(([szName]) => szName !== 'Medium')
      .map(([szName, szData]) => ({ name: szName, priceModifier: String(szData?.priceModifier ?? 0) }))
  ));
  const [targetCategory, setTargetCategory] = useState(category || categories[0] || '');
  const [imagePreview, setImagePreview] = useState(item?.imageUrl || '');
  const [imageChanged, setImageChanged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef(null);
  const saveLock = useRef(false);

  async function pickImage(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError('');
    if (file.size > 20 * 1024 * 1024) { setError('Pick a photo under 20 MB.'); return; }
    const reader = new FileReader();
    reader.onerror = () => setError('This photo could not be opened.');
    reader.onload = async () => {
      try {
        const compressed = await compressImage(reader.result);
        setImagePreview(compressed);
        setImageChanged(true);
      } catch (error) {
        setError(error.message);
      }
    };
    reader.readAsDataURL(file);
  }

  function buildSizesObject() {
    // Exactly like V1's AddItemForm: Medium is always present at +₱0.
    const sizesObj = { Medium: { priceModifier: 0 } };
    for (const s of extraSizes) {
      const szName = s.name.trim();
      if (!szName) continue;
      const mod = parseFloat(s.priceModifier);
      if (Number.isNaN(mod)) continue;
      sizesObj[szName] = { priceModifier: mod };
    }
    return sizesObj;
  }

  async function save() {
    if (saveLock.current) return;
    setError('');
    if (!name.trim()) { setError('Item name is required.'); return; }
    if (price === '' || Number.isNaN(Number(price))) { setError('Enter a valid base price.'); return; }
    const categoryError = createCategory ? categoryNameError(targetCategory) : '';
    if (categoryError || !targetCategory.trim()) { setError(categoryError || 'Pick a category.'); return; }
    for (const s of extraSizes) {
      if (s.name.trim() && (Number.isNaN(parseFloat(s.priceModifier)) || parseFloat(s.priceModifier) < 0)) {
        setError(`Additional price for "${s.name.trim()}" must be 0 or more.`);
        return;
      }
    }
    saveLock.current = true;
    setSaving(true);
    try {
      const payload = {
        name: name.trim(), price: Number(price), sizes: buildSizesObject(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(imagePreview && imageChanged ? { imageUrl: imagePreview } : {}),
      };
      if (mode === 'add') {
        await addItemToFirebase(branchId, targetCategory.trim(), slugify(name), payload, createCategory);
      } else {
        await updateItem(branchId, category, itemKey, payload);
      }
      onClose();
    } catch (e) {
      setError(e.message || 'Failed to save item.');
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  }

  const basePrice = Number(price) || 0;

  return (
    <Modal
      open
      onClose={() => { if (!saving) onClose(); }}
      title={mode === 'add' ? 'Add menu item' : `Edit ${item?.name}`}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn--primary" onClick={save} disabled={saving}>
            {saving ? <span className="spinner" style={{ borderTopColor: '#fff', borderColor: 'rgba(255,255,255,0.3)' }} /> : createCategory ? 'Add category and item' : mode === 'add' ? 'Add item' : 'Save changes'}
          </button>
        </>
      }
    >
      {error && <div className="login__error" role="alert" style={{ marginBottom: 'var(--sp-4)' }}>{error}</div>}
      <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
        <button
          type="button"
          className="menu-item__img"
          style={{ borderRadius: 'var(--r-md)', border: '1px dashed var(--border-strong)', aspectRatio: 'auto', height: 112, cursor: 'pointer', overflow: 'hidden', width: '100%' }}
          onClick={() => fileRef.current?.click()}
          aria-label="Upload item photo"
        >
          {imagePreview ? (
            <img src={imagePreview} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          ) : (
            <span style={{ display: 'grid', placeItems: 'center', gap: 6, padding: 20 }}>
              <ImagePlus size={26} />
              <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>Add a photo</span>
            </span>
          )}
        </button>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={pickImage} />

        <div>
          <label className="field-label" htmlFor="menu-field-1">Name *</label>
          <input id="menu-field-1" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Spanish Latte" />
        </div>
        <div style={{ display: 'grid', gap: 'var(--sp-3)', gridTemplateColumns: '1fr 1fr' }}>
          <div>
            <label className="field-label" htmlFor="menu-field-2">Base Price (₱) *</label>
            <input id="menu-field-2" className="input num" type="number" min="0" step="0.01" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
          </div>
          <div>
            <label className="field-label" htmlFor="menu-field-3">{createCategory ? 'New category' : 'Category'} *</label>
            {createCategory ? (
              <input id="menu-field-3" className="input" maxLength={120} placeholder="e.g. Drinks"
                value={targetCategory} onChange={e => setTargetCategory(e.target.value)} />
            ) : <select id="menu-field-3" className="select" value={targetCategory} onChange={(e) => setTargetCategory(e.target.value)} disabled={mode === 'edit'}>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>}
          </div>
        </div>

        {/* ── Size variants: final price = base + additional ── */}
        <div className="menu-sizes">
          <div className="flex-between" style={{ marginBottom: 'var(--sp-2)' }}>
            <label className="field-label" style={{ margin: 0 }}>Available Sizes</label>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setExtraSizes((s) => [...s, { name: '', priceModifier: '' }])}
            >
              <Plus size={13} /> Add size
            </button>
          </div>

          <div className="menu-sizes__row menu-sizes__row--fixed">
            <span className="menu-sizes__name">Medium</span>
            <span className="menu-sizes__mod muted">+ ₱0.00 (base)</span>
            <span className="menu-sizes__final num">= {peso(basePrice)}</span>
          </div>

          {extraSizes.map((s, idx) => {
            const mod = parseFloat(s.priceModifier);
            const final = basePrice + (Number.isNaN(mod) ? 0 : mod);
            return (
              <div className="menu-sizes__row" key={idx}>
                <input
                  className="input"
                  style={{ minHeight: 38 }}
                  placeholder="Size name (e.g. Large)"
                  value={s.name}
                  onChange={(e) => setExtraSizes((all) => all.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))}
                />
                <div style={{ position: 'relative' }}>
                  <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-3)', fontSize: 'var(--text-sm)' }}>+₱</span>
                  <input
                    className="input num"
                    style={{ minHeight: 38, paddingLeft: 30 }}
                    type="number"
                    min="0"
                    step="0.01"
                    inputMode="decimal"
                    placeholder="0"
                    aria-label={`Additional price for ${s.name || 'size'}`}
                    value={s.priceModifier}
                    onChange={(e) => setExtraSizes((all) => all.map((x, i) => (i === idx ? { ...x, priceModifier: e.target.value } : x)))}
                  />
                </div>
                <span className="menu-sizes__final num">= {peso(final)}</span>
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--sm"
                  style={{ color: 'var(--danger)' }}
                  onClick={() => setExtraSizes((all) => all.filter((_, i) => i !== idx))}
                  aria-label={`Remove size ${s.name || idx + 1}`}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            );
          })}
          <p className="card-sub" style={{ marginTop: 6 }}>
            Final selling price per size = base price + additional price. Medium is always available at the base price.
          </p>
        </div>

        <div>
          <label className="field-label" htmlFor="menu-field-4">Description</label>
          <textarea id="menu-field-4" className="textarea" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional short description" />
        </div>
      </div>
    </Modal>
  );
}

export default function MenuPage() {
  const { branchId } = useBranchData();
  const { can } = useAuth();
  const operational = useOperationalAccess();
  // Menu structure is manager-and-above. Staff still reach this page to flip
  // availability, which is the one menu action their role allows.
  const canEditMenu = operational && can(CAP.MANAGE_ITEMS);
  const canDelete = operational && can(CAP.DELETE_MENU_ITEM);
  // Named per action rather than borrowing MANAGE_MENU for all of it, so the
  // matrix says what the buttons actually do. They resolve to the same tier
  // today; if that ever changes, this decides it instead of having to notice.
  const canManageCategories = operational && can(CAP.MANAGE_MENU);
  const canRenameCategory = operational && can(CAP.RENAME_CATEGORY);
  const canDeleteCategory = operational && can(CAP.DELETE_CATEGORY);
  const [categories, setCategories] = useState([]);
  const [itemsByCategory, setItemsByCategory] = useState({});
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [availabilityFilter, setAvailabilityFilter] = useState('all');
  const [itemStates, setItemStates] = useState({});
  const pendingItems = useRef(new Set());
  const canToggle = operational && can(CAP.TOGGLE_AVAILABILITY);
  const [collapsed, setCollapsed] = useState({});
  const [newCategory, setNewCategory] = useState('');
  const [categoryError, setCategoryError] = useState('');
  const categoryInput = useRef(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  // Which category is being renamed, and the value in its input. Renaming is a
  // small edit on one screen, so it happens in place rather than in a dialog.
  const [renaming, setRenaming] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [modal, setModal] = useState(null); // { mode, category, itemKey, item }
  const [confirmDelete, setConfirmDelete] = useState(null); // { category, itemKey, item } | { category }
  const [logsOpen, setLogsOpen] = useState(false);
  const [menuLogs, setMenuLogs] = useState([]);
  const [auditStatus, setAuditStatus] = useState('loading');
  const [auditAttempt, setAuditAttempt] = useState(0);

  useEffect(() => {
    if (!branchId) return undefined;
    let active = true;
    setLoaded(false);
    setReadError(null);
    const stop = onCategoriesChange(branchId, (names, items) => {
      if (!active) return;
      setCategories(names);
      setItemsByCategory(items);
      setLoaded(true);
    }, (error) => {
      if (!active) return;
      active = false;
      setReadError(error);
      setCategories([]);
      setItemsByCategory({});
    });
    return () => { active = false; stop(); };
  }, [branchId, attempt]);

  useEffect(() => {
    if (!branchId || !logsOpen) return undefined;
    let active = true;
    setAuditStatus('loading');
    const stop = onMenuLogsChange(branchId, (data) => { if (active) { setMenuLogs(data); setAuditStatus('ready'); } }, () => { if (active) { active = false; setAuditStatus('error'); } });
    return () => { active = false; stop(); };
  }, [branchId, logsOpen, auditAttempt]);

  const actionLock = useRef(false);
  async function run(label, fn) {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(label);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e.message || 'Action failed.');
    } finally {
      actionLock.current = false;
      setBusy('');
    }
  }

  function submitCategory(event) {
    event.preventDefault();
    if (busy || !canManageCategories || !loaded || readError) return;
    const name = newCategory.trim();
    const message = categoryNameError(name);
    if (message) {
      setCategoryError(message);
      categoryInput.current?.focus();
      return;
    }
    run('addcat', async () => {
      await addCategory(branchId, name);
      setNewCategory('');
    });
  }

  function submitRename(current) {
    const next = renameValue.trim();
    if (!next || next === current) return;
    run('rencat', async () => {
      await renameCategory(branchId, current, next);
      setRenaming('');
      setRenameValue('');
    });
  }

  async function toggleAvailability(cat, key, available) {
    const id = `${cat}/${key}`;
    if (!canToggle || pendingItems.current.has(id)) return;
    pendingItems.current.add(id);
    setItemStates((all) => ({ ...all, [id]: { pending: true } }));
    try {
      await setItemAvailability(branchId, cat, key, !available);
      setItemStates((all) => ({ ...all, [id]: { message: 'Availability saved.' } }));
    } catch (error) {
      setItemStates((all) => ({ ...all, [id]: { error: error.message || 'Could not save availability. Try again.' } }));
    } finally { pendingItems.current.delete(id); }
  }

  const clearFilters = () => { setSearch(''); setCategoryFilter('all'); setAvailabilityFilter('all'); };
  const filtering = search.trim() || categoryFilter !== 'all' || availabilityFilter !== 'all';
  const visibleCategories = categories.filter((cat) => categoryFilter === 'all' || cat === categoryFilter)
    .map((cat) => [cat, Object.fromEntries(Object.entries(itemsByCategory[cat] || {}).filter(([, item]) => {
      const available = item.available !== false && item.available !== 'false';
      return (!search.trim() || `${item.name} ${cat}`.toLowerCase().includes(search.trim().toLowerCase()))
        && (availabilityFilter === 'all' || (availabilityFilter === 'available' ? available : !available));
    }))]).filter(([, items]) => !filtering || Object.keys(items).length > 0);

  const visibleCount = visibleCategories.reduce((sum, [, items]) => sum + Object.keys(items).length, 0);
  const totalItems = useMemo(
    () => Object.values(itemsByCategory).reduce((s, items) => s + Object.keys(items).length, 0),
    [itemsByCategory]
  );

  return (
    <>
      <ReadOnlyNotice />
      <div className="flex-between rise" style={{ marginBottom: 'var(--sp-5)', flexWrap: 'wrap' }}>
        <p className="card-sub" style={{ margin: 0 }}>
          Availability updates automatically with stock.
        </p>
        <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
          <button className="btn btn--secondary btn--sm" onClick={() => setLogsOpen(true)}>
            <ScrollText size={14} /> Change log
          </button>
          <button className="btn btn--primary btn--sm" hidden={!canEditMenu}
            disabled={!canEditMenu || !loaded || !!readError || !!busy || (!categories.length && !canManageCategories)}
            onClick={() => setModal(categories.length ? { mode: 'add' } : { mode: 'add', createCategory: true, category: newCategory.trim() })}>
            <Plus size={14} /> Add item
          </button>
        </div>
      </div>

      <div className="workflow-toolbar" aria-label="Menu filters">
        <label className="workflow-search">Search menu<input className="input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Item or category" /></label>
        <label>Category<select aria-label="Category" className="select" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}><option value="all">All categories</option>{categories.map((cat) => <option key={cat}>{cat}</option>)}</select></label>
        <label>Availability<select aria-label="Availability" className="select" value={availabilityFilter} onChange={(e) => setAvailabilityFilter(e.target.value)}><option value="all">All items</option><option value="available">Available</option><option value="soldout">Sold out</option></select></label>
        {filtering && <button className="btn btn--secondary" onClick={clearFilters}>Clear filters</button>}
      </div>
      {error && !confirmDelete && <div className="login__error" role="alert" style={{ marginBottom: 'var(--sp-4)' }}>{error}</div>}

      {loaded && !readError && (
        <div className="menu__results">
          <p className="workflow-count" role="status">
            {filtering ? `${visibleCount} of ` : ''}{totalItems} {totalItems === 1 ? 'item' : 'items'}
            {!filtering && ` in ${categories.length} ${categories.length === 1 ? 'category' : 'categories'}`}
          </p>
          {canManageCategories && (
            <details open={categories.length === 0}>
              <summary>Add category</summary>
              <form className="menu__addCat" onSubmit={submitCategory}>
                <input
                  ref={categoryInput} className="input" maxLength={120}
                  value={newCategory} disabled={busy === 'addcat'}
                  onChange={(event) => { setNewCategory(event.target.value); setCategoryError(''); }}
                  aria-label="New category name" placeholder="Category name, e.g. Drinks"
                  aria-required="true" aria-invalid={!!categoryError}
                  aria-describedby={categoryError ? 'menu-category-error' : undefined}
                />
                <button type="submit" className="btn btn--primary" disabled={!!busy}>
                  {busy === 'addcat' ? 'Creating…' : 'Create category'}
                </button>
                {categoryError && <div id="menu-category-error" className="login__error" role="alert" style={{ flexBasis: '100%' }}>{categoryError}</div>}
              </form>
            </details>
          )}
        </div>
      )}

      {readError ? <ReadState label="menu" resource={{ status: 'error', retry: () => setAttempt((n) => n + 1) }} /> : !loaded ? (
        <div className="menu__grid" role="status" aria-label="Loading menu">
          {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 240, borderRadius: 'var(--r-lg)' }} />)}
        </div>
      ) : categories.length === 0 ? (
        <div className="empty">
          <span className="empty__icon"><UtensilsCrossed size={24} /></span>
          <div className="empty__title">Your menu starts here</div>
          <p>{canManageCategories && canEditMenu ? 'Choose Add item to create your first category and item together.' : 'Your manager can add items to this branch.'}</p>
        </div>
      ) : (
        visibleCategories.length === 0 ? <div className="empty"><h2>No menu items match</h2><p>Try another search or clear the filters.</p></div> : visibleCategories.map(([cat, items]) => {
          const isCollapsed = !filtering && collapsed[cat];
          return (
            <section className="menu__cat rise-2" key={cat}>
              <div className="menu__catHead">
                <h2 className="menu__catTitle">
                  {filtering ? `${cat} (${Object.keys(items).length})` : (
                    <button
                      className="btn btn--ghost"
                      onClick={() => setCollapsed((c) => ({ ...c, [cat]: !c[cat] }))}
                      aria-expanded={!isCollapsed}
                    >
                      {isCollapsed ? <ChevronRight size={17} /> : <ChevronDown size={17} />}
                      {cat}
                      <span className="pill pill--neutral num">{Object.keys(items).length}</span>
                    </button>
                  )}
                </h2>
                {(canRenameCategory || canDeleteCategory) && (
                  <div className="flex gap-2">
                    {canRenameCategory && renaming !== cat && (
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() => { setRenaming(cat); setRenameValue(cat); setError(''); }}
                      >
                        <Pencil size={13} /> Rename
                      </button>
                    )}
                    {canDeleteCategory && renaming !== cat && (
                      <button className="btn btn--ghost btn--sm" style={{ color: 'var(--danger)' }} onClick={() => { setError(''); setConfirmDelete({ category: cat }); }}>
                        <Trash2 size={13} /> Delete
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Renaming in place. This previously used window.prompt(), which is
                  refused by any page inside a sandboxed frame and silently returns
                  null in the Android WebView the device uses — the button looked
                  live and did nothing. An input also lets the name be checked here,
                  where a bad one can be corrected, instead of after the fact. */}
              {renaming === cat && (
                <div className="menu__rename">
                  <input
                    className="input"
                    value={renameValue}
                    autoFocus
                    aria-label={`New name for ${cat}`}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitRename(cat);
                      if (e.key === 'Escape') { setRenaming(''); setRenameValue(''); }
                    }}
                  />
                  <button
                    className="btn btn--primary btn--sm"
                    disabled={!renameValue.trim() || renameValue.trim() === cat || busy === 'rencat'}
                    onClick={() => submitRename(cat)}
                  >
                    {busy === 'rencat' ? 'Renaming…' : 'Save'}
                  </button>
                  <button
                    className="btn btn--ghost btn--sm"
                    onClick={() => { setRenaming(''); setRenameValue(''); }}
                  >
                    Cancel
                  </button>
                </div>
              )}

              {!isCollapsed && (
                Object.keys(items).length === 0 ? (
                  <p className="card-sub" style={{ padding: '0 4px' }}>No items in this category yet.</p>
                ) : (
                  <div className="menu__grid">
                    {Object.entries(items).map(([key, item]) => {
                      const available = item.available !== false && item.available !== 'false';
                      return (
                        <div key={key} className={`card card--hover menu-item ${available ? '' : 'menu-item--unavailable'}`}>
                          {item.imageUrl ? (
                            <img className="menu-item__img" src={item.imageUrl} alt={item.name} loading="lazy" />
                          ) : (
                            <div className="menu-item__img"><UtensilsCrossed size={26} /></div>
                          )}
                          <div className="menu-item__body">
                            <div className="flex-between">
                              <span className="menu-item__name">
                                {item.isBestSeller && <Star size={14} fill="var(--accent)" style={{ color: 'var(--accent)' }} />}
                                {item.name}
                              </span>
                              <span className="menu-item__price">
                                {item.sizes && Object.keys(item.sizes).length > 1 ? `Base ${peso(item.price)}` : peso(item.price)}
                              </span>
                            </div>
                            {item.sizes && Object.keys(item.sizes).length > 1 && (
                              <div className="menu-item__sizes">
                                {Object.entries(item.sizes).map(([szName, szData]) => (
                                  <span className="pill pill--neutral num" key={szName} title={`${szName}: base ${peso(item.price)} + ${peso(szData?.priceModifier || 0)}`}>
                                    {szName} {peso(Number(item.price || 0) + Number(szData?.priceModifier || 0))}
                                  </span>
                                ))}
                              </div>
                            )}
                            <div className="flex-between">
                              <span className={`pill ${available ? 'pill--success' : 'pill--danger'}`}>
                                {available ? 'Available' : 'Sold out'}
                              </span>
                            </div>
                            {itemStates[`${cat}/${key}`]?.error && <p role="alert" className="workflow-error">{itemStates[`${cat}/${key}`].error}</p>}
                            {itemStates[`${cat}/${key}`]?.message && <p role="status" className="card-sub">{itemStates[`${cat}/${key}`].message}</p>}
                            <div className="menu-item__actions">
                              {canEditMenu && (
                                <button className="btn btn--ghost btn--sm" onClick={() => setModal({ mode: 'edit', category: cat, itemKey: key, item })} aria-label={`Edit ${item.name}`}>
                                  <Pencil size={13} />
                                </button>
                              )}
                              <button
                                className="btn btn--ghost btn--sm"
                                title={available ? 'Mark sold out' : 'Mark available'}
                                onClick={() => toggleAvailability(cat, key, available)}
                                hidden={!canToggle}
                                disabled={itemStates[`${cat}/${key}`]?.pending}
                                aria-label={available ? `Mark ${item.name} sold out` : `Mark ${item.name} available`}
                              >
                                {available ? <EyeOff size={13} /> : <Eye size={13} />}
                                {itemStates[`${cat}/${key}`]?.pending ? 'Saving…' : available ? 'Mark sold out' : 'Mark available'}
                              </button>
                              <button
                                className="btn btn--ghost btn--sm"
                                title={item.isBestSeller ? 'Remove best-seller badge' : 'Mark as best seller'}
                                onClick={() => run('star', () => setBestSeller(branchId, cat, key, !item.isBestSeller))}
                                aria-label={`Toggle best seller for ${item.name}`}
                                hidden={!canEditMenu}
                              >
                                <Star size={13} fill={item.isBestSeller ? 'var(--accent)' : 'none'} style={item.isBestSeller ? { color: 'var(--accent)' } : undefined} />
                              </button>
                              {canDelete && (
                                <button
                                  className="btn btn--ghost btn--sm"
                                  style={{ color: 'var(--danger)', marginLeft: 'auto' }}
                                  onClick={() => { setError(''); setConfirmDelete({ category: cat, itemKey: key, item }); }}
                                  aria-label={`Delete ${item.name}`}
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )
              )}
            </section>
          );
        })
      )}

      {modal && canEditMenu && loaded && !readError && (!modal.createCategory || canManageCategories) && (
        <ItemModal
          mode={modal.mode}
          createCategory={modal.createCategory}
          branchId={branchId}
          category={modal.category}
          itemKey={modal.itemKey}
          item={modal.item}
          categories={categories}
          onClose={() => setModal(null)}
        />
      )}

      <Modal
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        title={confirmDelete?.itemKey ? `Delete ${confirmDelete.item?.name}?` : `Delete category "${confirmDelete?.category}"?`}
        subtitle={confirmDelete?.itemKey
          ? 'The item is removed from the menu. Past sales analytics are kept.'
          : 'All items inside this category will be removed from the menu.'}
        footer={
          <>
            <button className="btn btn--ghost" onClick={() => setConfirmDelete(null)}>Cancel</button>
            <button
              className="btn btn--danger"
              onClick={() => run('delete', async () => {
                if (confirmDelete.itemKey) {
                  await deleteItem(branchId, confirmDelete.category, confirmDelete.itemKey);
                } else {
                  await removeCategory(branchId, confirmDelete.category);
                }
                setConfirmDelete(null);
              })}
              disabled={busy === 'delete'}
            >
              {busy === 'delete' ? 'Deleting…' : 'Delete permanently'}
            </button>
          </>
        }
      >
        {error && <p role="alert">{error}</p>}
      </Modal>

      <Modal open={logsOpen} onClose={() => setLogsOpen(false)} title="Menu change log" subtitle="Server audit of catalog and inventory settings" size="lg">
        {auditStatus !== 'ready' ? <ReadState label="change log" resource={{ status: auditStatus, retry: () => setAuditAttempt((n) => n + 1) }} /> : menuLogs.length === 0 ? (
          <p className="card-sub">No menu changes recorded yet.</p>
        ) : (
          // Fixed cap, not `55vh`: viewport units are 0 in the Android WebView,
          // and `%` would not resolve because .modal-panel's own height is auto
          // (only its max-height is bounded). The panel scrolls regardless.
          <div style={{ display: 'grid', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
            {menuLogs.slice(0, 100).map((log) => (
              <div className="alert-row" key={log.id}>
                <span style={{ flex: 1, color: 'var(--text-2)' }}>{log.action}</span>
                <span className="muted" style={{ fontSize: 'var(--text-xs)', flexShrink: 0 }}>
                  {log.email?.split('@')[0] || 'Verified staff'} · {log.timestamp ? new Date(log.timestamp).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}
