/** The "Download BibTeX" button in the API docs' citation box. */

/** Wires the button to hand the visitor the citation the server put on it, as a .bib file. */
export function setupBibtexDownload() {
  const button = document.getElementById('download-bibtex');
  button.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([button.dataset.bibtex], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'project_sidewalk.bib';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });
}
