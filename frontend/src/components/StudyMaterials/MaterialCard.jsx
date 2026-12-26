import React from 'react';
import Button from '../Button';
import Badge from '../Badge';
import { signedFileUrl } from '../../utils/fileUrl';

const MaterialCard = ({ material, onDelete }) => {
  const getCategoryIcon = (type) => {
    const svgProps = "w-5 h-5 text-acc";
    const icons = {
      pdf: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
        </svg>
      ),
      ppt: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M7 12l3-3 3 3 4-4M8 21h8M12 17V3" />
        </svg>
      ),
      pptx: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M7 12l3-3 3 3 4-4M8 21h8M12 17V3" />
        </svg>
      ),
      doc: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      ),
      docx: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      ),
      video: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
        </svg>
      ),
      audio: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3" />
        </svg>
      ),
      image: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
      ),
      link: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
        </svg>
      ),
      spreadsheet: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      ),
      zip: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-14v4m0 0l-8 4m8-4l8 4m-8 0v10" />
        </svg>
      ),
      notes: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      ),
      exercises: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
        </svg>
      ),
      reading: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
        </svg>
      ),
      other: (
        <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
        </svg>
      )
    };
    return (
      <div className="w-10 h-10 bg-acc-tint text-acc rounded-ctrl flex items-center justify-center shrink-0 border border-hair">
        {icons[type] || (
          <svg className={svgProps} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
          </svg>
        )}
      </div>
    );
  };

  const handleDownload = async () => {
    if (material.external_url) {
      window.open(material.external_url, '_blank', 'noopener,noreferrer');
    } else if (material.file_url) {
      const url = await signedFileUrl(material.file_url);
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const typeLabel = material.type || material.category || 'file';

  return (
    <div className="bg-card rounded-card border border-hair shadow-e-card hover:border-hairS hover:shadow-e-float transition-all p-5 flex flex-col justify-between gap-4">
      <div className="space-y-3">
        {/* Header */}
        <div className="flex items-start gap-3 min-w-0">
          {getCategoryIcon(typeLabel)}
          <div className="flex-1 min-w-0">
            <h4 className="font-bold text-label-sm text-ink truncate">{material.title}</h4>
            {material.description && (
              <p className="text-xs text-ink-3 mt-1 line-clamp-2 leading-relaxed">{material.description}</p>
            )}
          </div>
        </div>

        {/* Metadata & badges */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Badge variant="accent">{typeLabel}</Badge>
          <span className="text-micro text-ink-4 font-mono tabular-nums">
            {new Date(material.created_at).toLocaleDateString('en-IN')}
          </span>
          {(material.author_name || material.uploaded_by_name) && (
            <span className="text-micro text-ink-3 truncate max-w-[140px]">
              • {material.author_name || material.uploaded_by_name}
            </span>
          )}
          {material.batch_name && (
            <span className="text-micro font-semibold text-acc truncate block w-full">
              {material.batch_name}
            </span>
          )}
        </div>
      </div>

      {/* Actions */}
      <div className="flex items-center gap-2 pt-3 border-t border-hair">
        <Button onClick={handleDownload} size="xs" className="flex-1">
          {material.external_url ? 'Open Resource ↗' : 'Download File'}
        </Button>
        {onDelete && (
          <Button onClick={() => onDelete(material.id)} variant="danger" size="xs">
            Delete
          </Button>
        )}
      </div>
    </div>
  );
};

export default MaterialCard;
