package handler

import "testing"

func TestResolveSubmitID(t *testing.T) {
	cases := []struct {
		name       string
		header     string
		query      string
		want       string
		consistent bool
	}{
		{name: "header only", header: "key-a", want: "key-a", consistent: true},
		{name: "query only", query: "key-b", want: "key-b", consistent: true},
		{name: "same both", header: "key-a", query: "key-a", want: "key-a", consistent: true},
		{name: "trim same", header: " key-a ", query: "key-a", want: "key-a", consistent: true},
		{name: "empty both", want: "", consistent: true},
		{name: "mismatch", header: "key-a", query: "key-b", want: "", consistent: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := resolveSubmitID(tc.header, tc.query)
			if got != tc.want || ok != tc.consistent {
				t.Fatalf("resolveSubmitID(%q, %q) = (%q, %v)，期望 (%q, %v)", tc.header, tc.query, got, ok, tc.want, tc.consistent)
			}
		})
	}
}
