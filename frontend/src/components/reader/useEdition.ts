import { useEffect, useRef } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import { api, setEdition, type Edition } from '../../api'

/**
 * Which edition of a paper the reader shows, from the address: the paper as
 * published, its Chinese edition (`?ed=zh`), or its fine read typeset as a
 * short paper (`?ed=fine`). Registered with the api layer during render, so
 * every fetch the reader makes already asks for the right file; and the
 * Chinese edition, once chosen, is what the paper reopens in.
 */
export function useEdition(id: string, search: string, navigate: NavigateFunction): Edition {
  /** Which edition is on the pages: the paper as published, or the Chinese
   *  edition the translate job wrote (`?ed=zh`). Registered with the api layer
   *  here, in render, so every fetch below already asks for the right file. */
  // `?ed=fine`: the fine read, typeset as a short paper — read on pages like
  // the paper itself, with zoom and every marker; its marks are its own.
  const edParam = new URLSearchParams(search).get('ed')
  const edition: Edition = edParam === 'zh' ? 'zh' : edParam === 'fine' ? 'fine' : ''
  setEdition(id, edition)
  useEffect(() => {
    setEdition(id, edition)
    // Leaving the reader puts the paper back: a figure shown anywhere else is
    // the published one.
    return () => setEdition(id, '')
  }, [id, edition])
  /**
   * The edition comes back with the paper. Left reading in Chinese, the paper
   * reopens in Chinese — from the library, a link, anywhere that does not say
   * which edition it wants — provided the Chinese edition still exists. An
   * address that names `ed` is an explicit ask and wins.
   */
  const edArrived = useRef('')
  useEffect(() => {
    const key = `workbench.ed.${id}`
    const remember = () => {
      try {
        // The fine read is visited, not a way of reading the paper: it is not
        // what the paper reopens in.
        if (edition === 'fine') return
        if (edition) localStorage.setItem(key, edition)
        else localStorage.removeItem(key)
      } catch {
        /* private mode — the paper will open as published */
      }
    }
    if (edArrived.current === id) return remember()
    edArrived.current = id
    if (edition) return remember()
    let saved = ''
    try {
      saved = localStorage.getItem(key) ?? ''
    } catch {
      /* unreadable — open as published */
    }
    if (saved !== 'zh') return
    let live = true
    api
      .translation(id)
      .then((s) => {
        if (!live || !s.ready) return
        const q = new URLSearchParams(search)
        q.set('ed', 'zh')
        navigate(`/paper/${id}?${q}`, { replace: true })
      })
      .catch(() => {})
    return () => {
      live = false
    }
    // `search` is read once, on arrival: later changes are the reader's own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, edition, navigate])
  return edition
}
