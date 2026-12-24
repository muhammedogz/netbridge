//! Takes the messages out of the body of a gRPC call: each has five bytes in
//! front, with whether it is compressed and how long it is.

pub struct Frames {
    head: Vec<u8>,
    left: usize,
    size: usize,
    body: Vec<u8>,
    is_compressed: bool,
}

pub struct Message {
    /// As much of it as there was room for.
    pub body: Vec<u8>,
    pub size: usize,
}

impl Frames {
    pub fn new() -> Frames {
        Frames { head: Vec::new(), left: 0, size: 0, body: Vec::new(), is_compressed: false }
    }

    /// Calls `found` with each message that is complete. `room`: bytes to keep of one.
    pub fn feed(&mut self, mut data: &[u8], room: usize, mut found: impl FnMut(Message)) {
        while !data.is_empty() {
            if self.head.len() < 5 {
                let (head, rest) = data.split_at(data.len().min(5 - self.head.len()));
                self.head.extend_from_slice(head);
                data = rest;
                if let [flag, a, b, c, d] = self.head[..] {
                    self.is_compressed = flag & 1 != 0;
                    self.size = u32::from_be_bytes([a, b, c, d]) as usize;
                    self.left = self.size;
                    self.body = Vec::new();
                } else {
                    return;
                }
            }
            let (part, rest) = data.split_at(data.len().min(self.left));
            // Nobody could read a compressed one without the header that says how.
            let keep = if self.is_compressed { 0 } else { part.len().min(room.saturating_sub(self.body.len())) };
            self.body.extend_from_slice(part.get(..keep).unwrap_or(&[]));
            self.left -= part.len();
            data = rest;
            if self.left == 0 {
                self.head.clear();
                found(Message { body: std::mem::take(&mut self.body), size: self.size });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_in_pieces() {
        let wire = [0, 0, 0, 0, 2, 8, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 3, 7, 7, 7];
        for size in 1..wire.len() {
            let mut frames = Frames::new();
            let mut all = Vec::new();
            for piece in wire.chunks(size) {
                frames.feed(piece, 100, |m| all.push((m.body, m.size)));
            }
            assert_eq!(all, vec![(vec![8, 1], 2), (vec![], 0), (vec![], 3)]);
        }
    }
}
