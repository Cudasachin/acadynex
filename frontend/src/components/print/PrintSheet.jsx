import { useEffect, useRef, useState } from 'react';
import api from '../../services/api';

/**
 * PrintSheet — the one A4 document frame for every printable artefact.
 *
 * On screen it is deliberately invisible: the page keeps its dashboard
 * presentation, and only the running header/footer are revealed by the
 * `@media print` rules in `src/index.css`. A print initiated from a modal is
 * rendered through `utils/print.printElement`, which lifts this subtree into a
 * clean window, so the header/footer travel with the document.
 *
 * Props:
 *   id           - optional DOM id, used by printElement()
 *   title        - document title (e.g. "Attendance Register")
 *   subtitle     - class / cohort / student line under the title
 *   institute    - optional { name, address, email, phone, logo } object. When
 *                  omitted, the tenant branding endpoint is read once and
 *                  cached for every sheet on the page.
 *   meta         - optional [{ label, value }] strip under the header
 *   footerNote   - optional left-hand note in the printed footer
 *   className    - extra classes on the sheet root (e.g. hidden print:block)
 *   contentClassName - spacing applied to the content slot
 */

let brandingPromise = null;

function normaliseInstitute(value) {
  if (!value) return null;
  if (typeof value === 'string') return { name: value };
  return {
    name: value.name || value.institute_name || '',
    address: value.address || value.institute_address || '',
    email: value.email || value.institute_email || '',
    phone: value.phone || value.institute_phone || '',
    logo: value.logo || value.logo_url || value.institute_logo_url || '',
  };
}

function loadBranding() {
  if (!brandingPromise) {
    brandingPromise = api
      .get('/admin/branding')
      .then((res) => res.data?.branding || res.data || null)
      .catch(() => null);
  }
  return brandingPromise;
}

const DATE_FORMAT = { day: '2-digit', month: 'short', year: 'numeric' };

export default function PrintSheet({
  id,
  title = 'Document',
  subtitle,
  institute,
  meta = [],
  footerNote,
  className = '',
  contentClassName = '',
  children,
}) {
  const sheetRef = useRef(null);
  const [remoteBranding, setRemoteBranding] = useState(null);
  const [generatedAt] = useState(() => new Date());
  const [pageCount, setPageCount] = useState(1);

  useEffect(() => {
    if (institute) return undefined;
    let active = true;
    loadBranding().then((data) => {
      if (active) setRemoteBranding(normaliseInstitute(data));
    });
    return () => {
      active = false;
    };
  }, [institute]);

  // The footer sits at the end of the document, so its page number is the
  // final page. Measuring the sheet is enough to report a truthful "n of n"
  // without a pagination library. The CSS @page margin box additionally
  // stamps every intermediate page in browsers that support it.
  useEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return undefined;

    const measure = () => {
      const printableHeightPx = ((297 - 24 - 10) / 25.4) * 96;
      const next = Math.max(1, Math.ceil((sheet.scrollHeight + 1) / printableHeightPx));
      setPageCount((current) => (current === next ? current : next));
    };

    measure();
    window.addEventListener('beforeprint', measure);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(sheet);

    return () => {
      window.removeEventListener('beforeprint', measure);
      observer?.disconnect();
    };
  }, []);

  const school = (institute ? normaliseInstitute(institute) : remoteBranding) || {};
  const instituteName = school.name || 'Acadynex';
  const contact = [school.phone, school.email].filter(Boolean).join(' • ');
  const dateLabel = generatedAt.toLocaleDateString('en-IN', DATE_FORMAT);
  const metaItems = meta.filter((item) => item && item.value !== null && item.value !== undefined && item.value !== '');

  return (
    <div id={id} ref={sheetRef} className={`print-sheet ${className}`}>
      <div className="print-sheet-header" aria-hidden="true">
        <div className="print-sheet-identity">
          {school.logo ? (
            <img className="print-sheet-logo" src={school.logo} alt="" />
          ) : (
            <span className="print-sheet-monogram">{instituteName.charAt(0).toUpperCase()}</span>
          )}
          <div className="print-sheet-institute">
            <p className="print-sheet-institute-name">{instituteName}</p>
            {school.address && <p className="print-sheet-institute-line">{school.address}</p>}
            {contact && <p className="print-sheet-institute-line">{contact}</p>}
          </div>
        </div>

        <div className="print-sheet-title-block">
          <p className="print-sheet-kicker">Official document</p>
          <h1 className="print-sheet-title">{title}</h1>
          {subtitle && <p className="print-sheet-subtitle">{subtitle}</p>}
          <p className="print-sheet-date">Date: {dateLabel}</p>
        </div>
      </div>

      {metaItems.length > 0 && (
        <div className="print-sheet-meta" aria-hidden="true">
          {metaItems.map((item, index) => (
            <div key={`${item.label}-${index}`} className="print-sheet-meta-item">
              <span className="print-sheet-meta-label">{item.label}</span>
              <span className="print-sheet-meta-value">{item.value}</span>
            </div>
          ))}
        </div>
      )}

      <div className={`print-sheet-content ${contentClassName}`}>{children}</div>

      <div className="print-sheet-footer" aria-hidden="true">
        <span>{instituteName} · {title}</span>
        <span>{footerNote || `Generated ${dateLabel}`}</span>
        <span className="print-sheet-page">
          Page {pageCount} of {pageCount}
        </span>
      </div>
    </div>
  );
}
